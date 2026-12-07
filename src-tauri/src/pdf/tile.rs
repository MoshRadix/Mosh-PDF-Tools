//! Vector-preserving PDF poster / tile splitting engine.
//!
//! Splits any PDF page (standard or large-format A0/A1/A2/banner) into a grid
//! of A4 pages using Form XObjects and affine transformation matrices (`cm`),
//! preserving 100% vector sharpness, fonts, and line art.

use std::collections::{BTreeMap, HashSet};

use lopdf::{content::Content, Dictionary, Document, Object, ObjectId, Stream};
use serde::{Deserialize, Serialize};

use super::compose::A4;

const MM_TO_PT: f64 = 72.0 / 25.4;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TileOptions {
    /// 0-based page indices in the composed document to tile.
    pub page_indices: Vec<u32>,
    /// Scaling percentage (e.g. 100.0 for 1:1 original size, 200.0 for 200% poster).
    pub scale_percent: f64,
    /// "auto" | "portrait" | "landscape"
    pub orientation: String,
    /// Overlap between adjacent tiles in millimeters (0..25).
    pub overlap_mm: f64,
    /// Non-printable border / margin on each A4 sheet in millimeters (0..25).
    pub margin_mm: f64,
    /// Draw dashed cut/overlap lines and corner tile coordinates (e.g. R1C2).
    pub show_guides: bool,
    /// Excluded tiles formatted as "pageIndex:row:col" (0-based).
    #[serde(default)]
    pub excluded_tiles: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageTileGrid {
    pub page_index: u32,
    pub source_width_pt: f64,
    pub source_height_pt: f64,
    pub cols: u32,
    pub rows: u32,
    pub orientation: String,
    pub tile_width_pt: f64,
    pub tile_height_pt: f64,
    pub included_tiles: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TileSummary {
    pub total_sheets: u32,
    pub grids: Vec<PageTileGrid>,
}

fn rect_from_obj(obj: &Object) -> Option<[f64; 4]> {
    let arr = obj.as_array().ok()?;
    if arr.len() < 4 {
        return None;
    }
    let f = |o: &Object| -> Option<f64> {
        match o {
            Object::Real(v) => Some(*v as f64),
            Object::Integer(v) => Some(*v as f64),
            _ => None,
        }
    };
    Some([f(&arr[0])?, f(&arr[1])?, f(&arr[2])?, f(&arr[3])?])
}

fn get_inherited<'a>(doc: &'a Document, mut id: ObjectId, key: &[u8]) -> Option<&'a Object> {
    loop {
        let dict = doc.get_dictionary(id).ok()?;
        if let Ok(val) = dict.get(key) {
            return Some(val);
        }
        match dict.get(b"Parent").and_then(|o| o.as_reference()) {
            Ok(parent_id) => id = parent_id,
            Err(_) => return None,
        }
    }
}

fn page_box(doc: &Document, page_id: ObjectId) -> [f64; 4] {
    if let Some(obj) = get_inherited(doc, page_id, b"CropBox") {
        if let Some(r) = rect_from_obj(obj) {
            return r;
        }
    }
    if let Some(obj) = get_inherited(doc, page_id, b"MediaBox") {
        if let Some(r) = rect_from_obj(obj) {
            return r;
        }
    }
    [0.0, 0.0, A4.0 as f64, A4.1 as f64]
}

fn page_rotation(doc: &Document, page_id: ObjectId) -> i64 {
    let raw = get_inherited(doc, page_id, b"Rotate")
        .and_then(|o| o.as_i64().ok())
        .unwrap_or(0);
    ((raw % 360) + 360) % 360
}

/// Deep-copies `obj` from `src` into `out`, remapping all indirect references.
fn copy_object(
    src: &Document,
    out: &mut Document,
    obj: &Object,
    map: &mut std::collections::HashMap<ObjectId, ObjectId>,
) -> Object {
    match obj {
        Object::Reference(id) => {
            if let Some(&mapped) = map.get(id) {
                return Object::Reference(mapped);
            }
            if let Ok(target) = src.get_object(*id) {
                let new_id = out.new_object_id();
                map.insert(*id, new_id);
                let cloned = copy_object(src, out, target, map);
                out.objects.insert(new_id, cloned);
                Object::Reference(new_id)
            } else {
                Object::Null
            }
        }
        Object::Array(items) => {
            Object::Array(items.iter().map(|o| copy_object(src, out, o, map)).collect())
        }
        Object::Dictionary(d) => {
            let mut nd = Dictionary::new();
            for (k, v) in d.iter() {
                if k == b"Parent" {
                    continue;
                }
                nd.set(k.clone(), copy_object(src, out, v, map));
            }
            Object::Dictionary(nd)
        }
        Object::Stream(s) => {
            let mut nd = Dictionary::new();
            for (k, v) in s.dict.iter() {
                nd.set(k.clone(), copy_object(src, out, v, map));
            }
            let mut stream =
                Stream::new(nd, s.content.clone()).with_compression(s.allows_compression);
            stream.start_position = None;
            Object::Stream(stream)
        }
        other => other.clone(),
    }
}

fn compute_grid_for_orient(
    scaled_w: f64,
    scaled_h: f64,
    tile_w: f64,
    tile_h: f64,
    margin_pt: f64,
    overlap_pt: f64,
) -> (u32, u32, f64, f64, f64, f64) {
    let content_w = (tile_w - 2.0 * margin_pt).max(72.0);
    let content_h = (tile_h - 2.0 * margin_pt).max(72.0);
    let step_w = (content_w - overlap_pt).max(36.0);
    let step_h = (content_h - overlap_pt).max(36.0);

    let cols = if scaled_w <= content_w + 0.5 {
        1
    } else {
        1 + ((scaled_w - content_w) / step_w).ceil().max(0.0) as u32
    };
    let rows = if scaled_h <= content_h + 0.5 {
        1
    } else {
        1 + ((scaled_h - content_h) / step_h).ceil().max(0.0) as u32
    };
    (cols, rows, content_w, content_h, step_w, step_h)
}

fn resolve_tile_orientation(
    orientation: &str,
    scaled_w: f64,
    scaled_h: f64,
    margin_pt: f64,
    overlap_pt: f64,
) -> (&'static str, f64, f64, u32, u32, f64, f64, f64, f64) {
    let (pw, ph) = (A4.0 as f64, A4.1 as f64);
    let (lw, lh) = (A4.1 as f64, A4.0 as f64);

    match orientation {
        "portrait" => {
            let (c, r, cw, ch, sw, sh) =
                compute_grid_for_orient(scaled_w, scaled_h, pw, ph, margin_pt, overlap_pt);
            ("portrait", pw, ph, c, r, cw, ch, sw, sh)
        }
        "landscape" => {
            let (c, r, cw, ch, sw, sh) =
                compute_grid_for_orient(scaled_w, scaled_h, lw, lh, margin_pt, overlap_pt);
            ("landscape", lw, lh, c, r, cw, ch, sw, sh)
        }
        _ => {
            let p = compute_grid_for_orient(scaled_w, scaled_h, pw, ph, margin_pt, overlap_pt);
            let l = compute_grid_for_orient(scaled_w, scaled_h, lw, lh, margin_pt, overlap_pt);
            let p_total = p.0 * p.1;
            let l_total = l.0 * l.1;
            if l_total < p_total {
                ("landscape", lw, lh, l.0, l.1, l.2, l.3, l.4, l.5)
            } else {
                ("portrait", pw, ph, p.0, p.1, p.2, p.3, p.4, p.5)
            }
        }
    }
}

/// Generates a multi-page A4 tiled PDF from `src` according to `opts`.
pub fn generate_tiled_pdf(
    src: &Document,
    opts: &TileOptions,
) -> Result<(Document, TileSummary), String> {
    let src_pages: BTreeMap<u32, ObjectId> = src.get_pages();
    let total_src = src_pages.len() as u32;
    if total_src == 0 {
        return Err("Source document has no pages.".into());
    }

    let scale = (opts.scale_percent / 100.0).clamp(0.1, 20.0);
    let overlap_pt = opts.overlap_mm.clamp(0.0, 25.0) * MM_TO_PT;
    let margin_pt = opts.margin_mm.clamp(0.0, 25.0) * MM_TO_PT;
    let excluded: HashSet<&str> = opts.excluded_tiles.iter().map(|s| s.as_str()).collect();

    let mut out = Document::with_version("1.7");
    let pages_id = out.new_object_id();
    let mut out_page_ids: Vec<ObjectId> = Vec::new();
    let mut obj_map = std::collections::HashMap::new();

    // Shared Helvetica font for assembly guide labels.
    let font_id = if opts.show_guides {
        let mut f = Dictionary::new();
        f.set("Type", "Font");
        f.set("Subtype", "Type1");
        f.set("BaseFont", "Helvetica");
        Some(out.add_object(Object::Dictionary(f)))
    } else {
        None
    };

    let mut grids = Vec::new();
    let mut total_sheets = 0u32;

    let indices: Vec<u32> = if opts.page_indices.is_empty() {
        (0..total_src).collect()
    } else {
        opts.page_indices.clone()
    };

    for &page_idx in &indices {
        let page_num = page_idx + 1;
        let &src_page_id = src_pages
            .get(&page_num)
            .ok_or_else(|| format!("Page {page_num} out of bounds."))?;

        let raw_box = page_box(src, src_page_id);
        let bx0 = raw_box[0].min(raw_box[2]);
        let by0 = raw_box[1].min(raw_box[3]);
        let bx1 = raw_box[0].max(raw_box[2]);
        let by1 = raw_box[1].max(raw_box[3]);
        let rot = page_rotation(src, src_page_id);

        let (src_w, src_h) = if rot % 180 != 0 {
            ((by1 - by0).max(1.0), (bx1 - bx0).max(1.0))
        } else {
            ((bx1 - bx0).max(1.0), (by1 - by0).max(1.0))
        };

        let scaled_w = src_w * scale;
        let scaled_h = src_h * scale;

        let (orient_str, tile_w, tile_h, cols, rows, content_w, content_h, step_w, step_h) =
            resolve_tile_orientation(&opts.orientation, scaled_w, scaled_h, margin_pt, overlap_pt);

        // Build one Form XObject representing the normalized (rotated & origin-shifted) source page.
        let raw_content = src.get_page_content(src_page_id);
        let res_obj = get_inherited(src, src_page_id, b"Resources")
            .map(|r| copy_object(src, &mut out, r, &mut obj_map))
            .unwrap_or_else(|| Object::Dictionary(Dictionary::new()));

        let matrix: [f64; 6] = match rot {
            90 => [0.0, -1.0, 1.0, 0.0, -by0, bx1],
            180 => [-1.0, 0.0, 0.0, -1.0, bx1, by1],
            270 => [0.0, 1.0, -1.0, 0.0, by1, -bx0],
            _ => [1.0, 0.0, 0.0, 1.0, -bx0, -by0],
        };

        let mut xobj_dict = Dictionary::new();
        xobj_dict.set("Type", "XObject");
        xobj_dict.set("Subtype", "Form");
        xobj_dict.set("FormType", 1);
        xobj_dict.set(
            "BBox",
            vec![
                (bx0 as f32).into(),
                (by0 as f32).into(),
                (bx1 as f32).into(),
                (by1 as f32).into(),
            ],
        );
        xobj_dict.set(
            "Matrix",
            matrix.iter().map(|&v| Object::Real(v)).collect::<Vec<_>>(),
        );
        xobj_dict.set("Resources", res_obj);

        let mut xobj_stream = Stream::new(xobj_dict, raw_content).with_compression(true);
        let _ = xobj_stream.compress();
        let xobj_id = out.add_object(Object::Stream(xobj_stream));

        let xobj_name = format!("SrcP{page_idx}");
        let mut xobject_map = Dictionary::new();
        xobject_map.set(xobj_name.as_bytes(), Object::Reference(xobj_id));

        let mut page_resources = Dictionary::new();
        page_resources.set("XObject", Object::Dictionary(xobject_map));
        if let Some(fid) = font_id {
            let mut fonts = Dictionary::new();
            fonts.set("F1", Object::Reference(fid));
            page_resources.set("Font", Object::Dictionary(fonts));
        }
        let page_res_id = out.add_object(Object::Dictionary(page_resources));

        let mut included_for_page = 0u32;

        for r in 0..rows {
            for c in 0..cols {
                let key = format!("{page_idx}:{r}:{c}");
                if excluded.contains(key.as_str()) {
                    continue;
                }
                included_for_page += 1;
                total_sheets += 1;

                let tx = margin_pt - (c as f64) * step_w;
                let ty = tile_h - margin_pt - scaled_h + (r as f64) * step_h;

                let mut ops = format!(
                    "q\n{margin_pt:.3} {margin_pt:.3} {content_w:.3} {content_h:.3} re W n\n{scale:.6} 0 0 {scale:.6} {tx:.3} {ty:.3} cm\n/{xobj_name} Do\nQ\n"
                );

                if opts.show_guides {
                    // Subtle dashed cut border at printable content area.
                    let x0 = margin_pt;
                    let y0 = margin_pt;
                    let x1 = margin_pt + content_w;
                    let y1 = margin_pt + content_h;
                    ops.push_str(&format!(
                        "q\n0.55 0.55 0.60 RG\n0.5 w\n[4 3] 0 d\n{x0:.3} {y0:.3} {content_w:.3} {content_h:.3} re S\n"
                    ));
                    // Overlap lines on edges shared with adjacent tiles.
                    if overlap_pt > 0.5 {
                        ops.push_str("0.37 0.36 0.90 RG\n[2 3] 0 d\n");
                        if c > 0 {
                            let ox = x0 + overlap_pt;
                            ops.push_str(&format!("{ox:.3} {y0:.3} m {ox:.3} {y1:.3} l S\n"));
                        }
                        if c + 1 < cols {
                            let ox = x1 - overlap_pt;
                            ops.push_str(&format!("{ox:.3} {y0:.3} m {ox:.3} {y1:.3} l S\n"));
                        }
                        if r > 0 {
                            let oy = y1 - overlap_pt;
                            ops.push_str(&format!("{x0:.3} {oy:.3} m {x1:.3} {oy:.3} l S\n"));
                        }
                        if r + 1 < rows {
                            let oy = y0 + overlap_pt;
                            ops.push_str(&format!("{x0:.3} {oy:.3} m {x1:.3} {oy:.3} l S\n"));
                        }
                    }
                    // Corner tile coordinate label.
                    let label = if indices.len() > 1 {
                        format!("P{page_num} R{}C{}", r + 1, c + 1)
                    } else {
                        format!("R{}C{}", r + 1, c + 1)
                    };
                    let lx = x0 + 4.0;
                    let ly = y1 - 11.0;
                    ops.push_str(&format!(
                        "BT /F1 8 Tf 0.35 0.35 0.42 rg {lx:.3} {ly:.3} Td ({label}) Tj ET\nQ\n"
                    ));
                }

                // Validate content stream syntax via lopdf Content::decode? No need; ops is clean ASCII.
                let _ = Content::decode(ops.as_bytes());

                let mut content_stream = Stream::new(Dictionary::new(), ops.into_bytes());
                let _ = content_stream.compress();
                let content_id = out.add_object(Object::Stream(content_stream));

                let mut page_dict = Dictionary::new();
                page_dict.set("Type", "Page");
                page_dict.set("Parent", Object::Reference(pages_id));
                page_dict.set(
                    "MediaBox",
                    vec![0.into(), 0.into(), (tile_w as f32).into(), (tile_h as f32).into()],
                );
                page_dict.set("Resources", Object::Reference(page_res_id));
                page_dict.set("Contents", Object::Reference(content_id));
                let page_id = out.add_object(Object::Dictionary(page_dict));
                out_page_ids.push(page_id);
            }
        }

        grids.push(PageTileGrid {
            page_index: page_idx,
            source_width_pt: src_w,
            source_height_pt: src_h,
            cols,
            rows,
            orientation: orient_str.into(),
            tile_width_pt: tile_w,
            tile_height_pt: tile_h,
            included_tiles: included_for_page,
        });
    }

    if out_page_ids.is_empty() {
        return Err("All tiles were excluded. Enable at least one tile to generate a PDF.".into());
    }

    let mut pages_dict = Dictionary::new();
    pages_dict.set("Type", "Pages");
    pages_dict.set("Count", out_page_ids.len() as i64);
    pages_dict.set(
        "Kids",
        out_page_ids
            .iter()
            .map(|&id| Object::Reference(id))
            .collect::<Vec<_>>(),
    );
    out.objects.insert(pages_id, Object::Dictionary(pages_dict));

    let mut catalog = Dictionary::new();
    catalog.set("Type", "Catalog");
    catalog.set("Pages", Object::Reference(pages_id));
    let catalog_id = out.add_object(Object::Dictionary(catalog));
    out.trailer.set("Root", Object::Reference(catalog_id));

    Ok((out, TileSummary { total_sheets, grids }))
}
