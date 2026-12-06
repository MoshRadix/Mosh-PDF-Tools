//! PDF compression engine.
//!
//! * **Low** – lossless: removes duplicate streams, recompresses every
//!   compressible stream with maximum zlib effort, drops embedded page
//!   thumbnails and packs objects into compressed object streams.
//! * **Medium** – everything in Low, plus moderate image downsampling
//!   (longest edge ≤ 2000 px) and JPEG re-encoding at quality 72.
//! * **High** – everything in Low, plus aggressive image downsampling
//!   (longest edge ≤ 1200 px) and JPEG re-encoding at quality 45.
//!
//! Image work runs in parallel on all CPU cores via rayon.

use std::collections::{hash_map::DefaultHasher, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::sync::atomic::{AtomicU32, Ordering};

use flate2::{write::ZlibEncoder, Compression};
use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, DynamicImage, GrayImage, RgbImage};
use lopdf::{Document, Object, ObjectId, Stream};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Preset {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy)]
struct ImagePolicy {
    max_edge: u32,
    quality: u8,
    /// Re-encode an image only when the result is at most this fraction of the original.
    min_gain: f64,
}

impl Preset {
    fn image_policy(self) -> Option<ImagePolicy> {
        match self {
            Preset::Low => None,
            Preset::Medium => Some(ImagePolicy { max_edge: 2000, quality: 72, min_gain: 0.9 }),
            Preset::High => Some(ImagePolicy { max_edge: 1200, quality: 45, min_gain: 0.95 }),
        }
    }
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressStats {
    pub images_total: u32,
    pub images_optimized: u32,
    pub streams_recompressed: u32,
    pub duplicates_removed: u32,
}

/// Phase names reported through the progress callback.
pub type Progress<'a> = &'a (dyn Fn(&str, u32, u32) + Sync);

pub fn compress(doc: &mut Document, preset: Preset, progress: Progress) -> CompressStats {
    let mut stats = CompressStats::default();

    strip_thumbnails(doc, preset);
    stats.duplicates_removed = dedupe_streams(doc);

    if let Some(policy) = preset.image_policy() {
        let (total, optimized) = optimize_images(doc, policy, progress);
        stats.images_total = total;
        stats.images_optimized = optimized;
    } else {
        stats.images_total = count_images(doc);
    }

    stats.streams_recompressed = recompress_streams(doc, progress);
    doc.prune_objects();
    stats
}

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------

fn strip_thumbnails(doc: &mut Document, preset: Preset) {
    for obj in doc.objects.values_mut() {
        if let Object::Dictionary(d) = obj {
            if d.has_type(b"Page") {
                d.remove(b"Thumb");
                if preset == Preset::High {
                    // Private application data (e.g. Illustrator round-trip data).
                    d.remove(b"PieceInfo");
                }
            }
        }
    }
}

/// Collapses byte-identical streams (common after merging documents that embed
/// the same fonts or logos) into one object.
fn dedupe_streams(doc: &mut Document) -> u32 {
    let mut by_hash: HashMap<u64, Vec<ObjectId>> = HashMap::new();
    for (id, obj) in &doc.objects {
        if let Object::Stream(s) = obj {
            if s.content.len() < 64 {
                continue;
            }
            let mut h = DefaultHasher::new();
            s.content.len().hash(&mut h);
            s.dict.len().hash(&mut h);
            s.content.hash(&mut h);
            by_hash.entry(h.finish()).or_default().push(*id);
        }
    }

    let mut replace: HashMap<ObjectId, ObjectId> = HashMap::new();
    for ids in by_hash.values().filter(|ids| ids.len() > 1) {
        let mut canon: Vec<ObjectId> = Vec::new();
        'outer: for id in ids {
            for c in &canon {
                if doc.objects.get(id) == doc.objects.get(c) {
                    replace.insert(*id, *c);
                    continue 'outer;
                }
            }
            canon.push(*id);
        }
    }
    if replace.is_empty() {
        return 0;
    }
    doc.traverse_objects(|obj| {
        if let Object::Reference(id) = obj {
            if let Some(n) = replace.get(id) {
                *obj = Object::Reference(*n);
            }
        }
    });
    let removed = replace.len() as u32;
    for id in replace.keys() {
        doc.objects.remove(id);
    }
    removed
}

// ---------------------------------------------------------------------------
// Lossless stream recompression
// ---------------------------------------------------------------------------

fn zlib_best(data: &[u8]) -> Option<Vec<u8>> {
    let mut enc = ZlibEncoder::new(Vec::with_capacity(data.len() / 2), Compression::best());
    enc.write_all(data).ok()?;
    enc.finish().ok()
}

fn filter_names(s: &Stream) -> Vec<Vec<u8>> {
    s.filters().map(|f| f.into_iter().map(|n| n.to_vec()).collect()).unwrap_or_default()
}

/// Recompresses streams with maximum effort. Returns how many got smaller.
fn recompress_streams(doc: &mut Document, progress: Progress) -> u32 {
    let ids: Vec<ObjectId> = doc
        .objects
        .iter()
        .filter_map(|(id, o)| match o {
            Object::Stream(s) if s.allows_compression => Some(*id),
            _ => None,
        })
        .collect();
    let total = ids.len() as u32;
    let done = AtomicU32::new(0);

    let results: Vec<(ObjectId, Vec<u8>)> = ids
        .par_iter()
        .filter_map(|id| {
            let n = done.fetch_add(1, Ordering::Relaxed) + 1;
            if n % 32 == 0 || n == total {
                progress("Recompressing streams", n, total);
            }
            let Some(Object::Stream(s)) = doc.objects.get(id) else { return None };
            let filters = filter_names(s);
            let packed = match filters.as_slice() {
                [] => zlib_best(&s.content)?,
                [f] if f == b"FlateDecode" && !s.dict.has(b"DecodeParms") => {
                    let plain = s.decompressed_content().ok()?;
                    zlib_best(&plain)?
                }
                _ => return None,
            };
            (packed.len() + 16 < s.content.len()).then_some((*id, packed))
        })
        .collect();

    let count = results.len() as u32;
    for (id, packed) in results {
        if let Some(Object::Stream(s)) = doc.objects.get_mut(&id) {
            s.dict.set("Filter", "FlateDecode");
            s.dict.remove(b"DecodeParms");
            s.set_content(packed);
        }
    }
    count
}

// ---------------------------------------------------------------------------
// Lossy image optimisation
// ---------------------------------------------------------------------------

fn is_image(s: &Stream) -> bool {
    s.dict.get(b"Subtype").and_then(Object::as_name).map(|n| n == b"Image").unwrap_or(false)
}

fn count_images(doc: &Document) -> u32 {
    doc.objects.values().filter(|o| matches!(o, Object::Stream(s) if is_image(s))).count() as u32
}

/// Number of colour components, if the colour space is one we can safely re-encode.
fn components(doc: &Document, cs: &Object) -> Option<u8> {
    let (_, cs) = doc.dereference(cs).ok()?;
    match cs {
        Object::Name(n) if n == b"DeviceRGB" || n == b"CalRGB" => Some(3),
        Object::Name(n) if n == b"DeviceGray" || n == b"CalGray" => Some(1),
        Object::Array(arr) => {
            let family = arr.first()?.as_name().ok()?;
            match family {
                b"ICCBased" => {
                    let (_, icc) = doc.dereference(arr.get(1)?).ok()?;
                    match icc.as_stream().ok()?.dict.get(b"N").and_then(Object::as_i64).ok()? {
                        3 => Some(3),
                        1 => Some(1),
                        _ => None,
                    }
                }
                b"CalRGB" => Some(3),
                b"CalGray" => Some(1),
                _ => None, // Indexed, Separation, DeviceN, Lab...
            }
        }
        _ => None,
    }
}

struct NewImage {
    data: Vec<u8>,
    width: u32,
    height: u32,
    gray: bool,
}

fn int(s: &Stream, key: &[u8]) -> Option<i64> {
    s.dict.get(key).and_then(Object::as_i64).ok()
}

fn optimize_one(doc: &Document, s: &Stream, policy: ImagePolicy) -> Option<NewImage> {
    // Things JPEG re-encoding would break.
    if s.dict.get(b"ImageMask").and_then(Object::as_bool).unwrap_or(false)
        || s.dict.has(b"Decode")
        || matches!(s.dict.get(b"Mask"), Ok(Object::Array(_)))
    {
        return None;
    }
    let width = int(s, b"Width")? as u32;
    let height = int(s, b"Height")? as u32;
    if width < 16 || height < 16 || (width as u64 * height as u64) > 200_000_000 {
        return None;
    }
    let comps = components(doc, s.dict.get(b"ColorSpace").ok()?)?;
    let filters = filter_names(s);

    let img: DynamicImage = match filters.as_slice() {
        [f] if f == b"DCTDecode" => {
            let img = image::load_from_memory_with_format(&s.content, image::ImageFormat::Jpeg).ok()?;
            if img.width() != width || img.height() != height {
                return None;
            }
            img
        }
        [] | [_] if filters.iter().all(|f| f == b"FlateDecode") => {
            if int(s, b"BitsPerComponent")? != 8 {
                return None;
            }
            let raw = if filters.is_empty() { s.content.clone() } else { s.decompressed_content().ok()? };
            let expected = width as usize * height as usize * comps as usize;
            if raw.len() < expected {
                return None;
            }
            let raw = raw[..expected].to_vec();
            if comps == 3 {
                DynamicImage::ImageRgb8(RgbImage::from_raw(width, height, raw)?)
            } else {
                DynamicImage::ImageLuma8(GrayImage::from_raw(width, height, raw)?)
            }
        }
        _ => return None,
    };

    let longest = width.max(height);
    let img = if longest > policy.max_edge {
        let scale = policy.max_edge as f64 / longest as f64;
        let nw = ((width as f64 * scale).round() as u32).max(1);
        let nh = ((height as f64 * scale).round() as u32).max(1);
        img.resize_exact(nw, nh, FilterType::CatmullRom)
    } else {
        img
    };

    let gray = comps == 1;
    let mut data = Vec::new();
    let mut enc = JpegEncoder::new_with_quality(&mut data, policy.quality);
    if gray {
        enc.encode_image(&img.to_luma8()).ok()?;
    } else {
        enc.encode_image(&img.to_rgb8()).ok()?;
    }

    ((data.len() as f64) < s.content.len() as f64 * policy.min_gain).then_some(NewImage {
        data,
        width: img.width(),
        height: img.height(),
        gray,
    })
}

fn optimize_images(doc: &mut Document, policy: ImagePolicy, progress: Progress) -> (u32, u32) {
    // Soft masks are fine-grained alpha data; keep them lossless.
    let mut masks: HashSet<ObjectId> = HashSet::new();
    for obj in doc.objects.values() {
        if let Object::Stream(s) = obj {
            if is_image(s) {
                for key in [b"SMask".as_slice(), b"Mask".as_slice()] {
                    if let Ok(id) = s.dict.get(key).and_then(Object::as_reference) {
                        masks.insert(id);
                    }
                }
            }
        }
    }

    let candidates: Vec<ObjectId> = doc
        .objects
        .iter()
        .filter_map(|(id, o)| match o {
            Object::Stream(s) if is_image(s) && !masks.contains(id) => Some(*id),
            _ => None,
        })
        .collect();
    let total = candidates.len() as u32;
    let done = AtomicU32::new(0);
    progress("Optimizing images", 0, total);

    let doc_ref: &Document = doc;
    let results: Vec<(ObjectId, NewImage)> = candidates
        .par_iter()
        .filter_map(|id| {
            let out = match doc_ref.objects.get(id) {
                Some(Object::Stream(s)) => optimize_one(doc_ref, s, policy).map(|img| (*id, img)),
                _ => None,
            };
            let n = done.fetch_add(1, Ordering::Relaxed) + 1;
            progress("Optimizing images", n, total);
            out
        })
        .collect();

    let optimized = results.len() as u32;
    for (id, img) in results {
        if let Some(Object::Stream(s)) = doc.objects.get_mut(&id) {
            let d = &mut s.dict;
            d.set("Filter", "DCTDecode");
            d.remove(b"DecodeParms");
            d.set("Width", img.width as i64);
            d.set("Height", img.height as i64);
            d.set("BitsPerComponent", 8);
            d.set("ColorSpace", if img.gray { "DeviceGray" } else { "DeviceRGB" });
            s.set_content(img.data);
            s.allows_compression = false;
        }
    }
    (total, optimized)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf::compose::{serialize, tests::sample_doc};
    use lopdf::{dictionary, Dictionary};

    fn doc_with_image(w: u32, h: u32) -> Document {
        let mut doc = sample_doc(1, "IMG");
        // A smooth gradient: compresses poorly with Flate, well with JPEG.
        let mut raw = Vec::with_capacity((w * h * 3) as usize);
        for y in 0..h {
            for x in 0..w {
                raw.extend_from_slice(&[(x * 255 / w) as u8, (y * 255 / h) as u8, ((x ^ y) & 0xff) as u8]);
            }
        }
        let img = Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image", "Width" => w as i64, "Height" => h as i64,
                "ColorSpace" => "DeviceRGB", "BitsPerComponent" => 8,
            },
            raw,
        );
        let img_id = doc.add_object(img);
        let page_id = *doc.get_pages().values().next().unwrap();
        let page = doc.get_object_mut(page_id).unwrap().as_dict_mut().unwrap();
        let mut xobj = Dictionary::new();
        xobj.set("Im1", img_id);
        page.set("Resources", dictionary! { "XObject" => xobj });
        doc
    }

    #[test]
    fn presets_shrink_progressively() {
        let mut sizes = vec![];
        for preset in [Preset::Low, Preset::Medium, Preset::High] {
            let mut doc = doc_with_image(2400, 1800);
            let stats = compress(&mut doc, preset, &|_, _, _| {});
            let bytes = serialize(&mut doc).unwrap();
            let reloaded = Document::load_mem(&bytes).unwrap();
            assert_eq!(reloaded.get_pages().len(), 1);
            if preset != Preset::Low {
                assert_eq!(stats.images_optimized, 1, "{preset:?}");
            }
            sizes.push(bytes.len());
        }
        assert!(sizes[1] < sizes[0], "{sizes:?}");
        assert!(sizes[2] < sizes[1], "{sizes:?}");
    }

    #[test]
    fn dedupe_collapses_identical_streams() {
        let mut doc = sample_doc(1, "D");
        let s = Stream::new(Dictionary::new(), vec![7u8; 500]);
        let a = doc.add_object(s.clone());
        let b = doc.add_object(s);
        let page_id = *doc.get_pages().values().next().unwrap();
        let page = doc.get_object_mut(page_id).unwrap().as_dict_mut().unwrap();
        page.set("Contents", vec![Object::Reference(a), Object::Reference(b)]);
        assert_eq!(dedupe_streams(&mut doc), 1);
    }
}
