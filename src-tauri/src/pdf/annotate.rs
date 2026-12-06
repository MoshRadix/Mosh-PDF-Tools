//! PDF form filling (AcroForm) and annotation writing (Highlight, Ink, Rect, FreeText, Note).
//!
//! Every annotation gets a standard PDF `/AP /N` appearance stream so it renders
//! identically across PDF.js, Chrome, Edge, macOS Preview, and Adobe Reader.

use std::collections::{HashMap, HashSet};

use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream};
use serde::Deserialize;

use super::faruma::{embed_faruma_font, encode_faruma_line, has_divehi};

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum FormValue {
    Bool(bool),
    Multi(Vec<String>),
    Text(String),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PageAnnotation {
    Highlight {
        rect: [f64; 4],
        color: [f64; 3],
        #[serde(default = "default_opacity")]
        opacity: f64,
    },
    Ink {
        paths: Vec<Vec<[f64; 2]>>,
        color: [f64; 3],
        stroke_width: f64,
    },
    Rect {
        rect: [f64; 4],
        color: [f64; 3],
        stroke_width: f64,
        fill_color: Option<[f64; 3]>,
    },
    Text {
        rect: [f64; 4],
        text: String,
        font_size: f64,
        color: [f64; 3],
        fill_color: Option<[f64; 3]>,
    },
    Note {
        rect: [f64; 4],
        text: String,
        color: [f64; 3],
    },
    Signature {
        rect: [f64; 4],
        signature_id: String,
    },
    Stamp {
        rect: [f64; 4],
        text: String,
        color: [f64; 3],
        rounded_border: bool,
    },
}

fn default_opacity() -> f64 {
    0.35
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn ensure_helv_font(doc: &mut Document) -> ObjectId {
    doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    })
}

fn pdf_escape_literal(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len() + 4);
    out.push(b'(');
    for b in s.bytes() {
        match b {
            b'\\' | b'(' | b')' => {
                out.push(b'\\');
                out.push(b);
            }
            b'\r' => out.extend_from_slice(b"\\r"),
            b'\n' => out.extend_from_slice(b"\\n"),
            0x20..=0x7e => out.push(b),
            _ => out.push(b'?'),
        }
    }
    out.push(b')');
    out
}

fn norm_rect(r: [f64; 4]) -> [f64; 4] {
    [r[0].min(r[2]), r[1].min(r[3]), r[0].max(r[2]), r[1].max(r[3])]
}

fn rect_array(r: [f64; 4]) -> Vec<Object> {
    vec![
        Object::Real(r[0]),
        Object::Real(r[1]),
        Object::Real(r[2]),
        Object::Real(r[3]),
    ]
}

fn color_array(c: [f64; 3]) -> Vec<Object> {
    vec![Object::Real(c[0]), Object::Real(c[1]), Object::Real(c[2])]
}

fn make_xobject(
    doc: &mut Document,
    bbox: [f64; 4],
    resources: Dictionary,
    content: Vec<u8>,
) -> ObjectId {
    let mut dict = dictionary! {
        "Type" => "XObject",
        "Subtype" => "Form",
        "FormType" => 1,
        "BBox" => rect_array(bbox),
    };
    if !resources.is_empty() {
        dict.set("Resources", resources);
    }
    doc.add_object(Stream::new(dict, content))
}

// ---------------------------------------------------------------------------
// Page Annotations
// ---------------------------------------------------------------------------

pub struct AnnotFonts {
    pub helv_id: ObjectId,
    helv_bold_id: Option<ObjectId>,
    faruma_id: Option<ObjectId>,
}

impl AnnotFonts {
    pub fn new(doc: &mut Document) -> Self {
        Self {
            helv_id: ensure_helv_font(doc),
            helv_bold_id: None,
            faruma_id: None,
        }
    }

    fn helv_bold(&mut self, doc: &mut Document) -> ObjectId {
        *self.helv_bold_id.get_or_insert_with(|| {
            doc.add_object(dictionary! {
                "Type" => "Font",
                "Subtype" => "Type1",
                "BaseFont" => "Helvetica-Bold",
                "Encoding" => "WinAnsiEncoding",
            })
        })
    }

    fn faruma(&mut self, doc: &mut Document) -> ObjectId {
        *self.faruma_id.get_or_insert_with(|| embed_faruma_font(doc))
    }
}

pub fn append_page_annotations(
    doc: &mut Document,
    page_id: ObjectId,
    annots: &[PageAnnotation],
    fonts: &mut AnnotFonts,
    signatures: &HashMap<String, Vec<u8>>,
) {
    if annots.is_empty() {
        return;
    }

    let mut new_ids = Vec::with_capacity(annots.len());
    for annot in annots {
        let id = match annot {
            PageAnnotation::Highlight { rect, color, opacity } => {
                build_highlight(doc, *rect, *color, *opacity)
            }
            PageAnnotation::Ink { paths, color, stroke_width } => {
                build_ink(doc, paths, *color, *stroke_width)
            }
            PageAnnotation::Rect { rect, color, stroke_width, fill_color } => {
                build_rect(doc, *rect, *color, *stroke_width, *fill_color)
            }
            PageAnnotation::Text { rect, text, font_size, color, fill_color } => {
                build_freetext(doc, *rect, text, *font_size, *color, *fill_color, fonts)
            }
            PageAnnotation::Note { rect, text, color } => build_note(doc, *rect, text, *color),
            PageAnnotation::Signature { rect, signature_id } => {
                signatures.get(signature_id).and_then(|png| build_signature(doc, *rect, png))
            }
            PageAnnotation::Stamp { rect, text, color, rounded_border } => {
                build_stamp(doc, *rect, text, *color, *rounded_border, fonts)
            }
        };
        if let Some(id) = id {
            new_ids.push(id);
        }
    }

    if new_ids.is_empty() {
        return;
    }

    // Read existing /Annots (may be inline Array or Reference to Array).
    let existing_ref = doc
        .get_dictionary(page_id)
        .and_then(|d| d.get(b"Annots"))
        .and_then(Object::as_reference)
        .ok();

    if let Some(arr_id) = existing_ref {
        if let Ok(Object::Array(arr)) = doc.get_object_mut(arr_id) {
            arr.extend(new_ids.into_iter().map(Object::Reference));
            return;
        }
    }

    if let Ok(Object::Dictionary(page_dict)) = doc.get_object_mut(page_id) {
        let mut arr = match page_dict.get(b"Annots") {
            Ok(Object::Array(a)) => a.clone(),
            _ => Vec::new(),
        };
        arr.extend(new_ids.into_iter().map(Object::Reference));
        page_dict.set("Annots", arr);
    }
}

fn build_highlight(
    doc: &mut Document,
    rect: [f64; 4],
    color: [f64; 3],
    opacity: f64,
) -> Option<ObjectId> {
    let [x1, y1, x2, y2] = norm_rect(rect);
    if (x2 - x1) < 1.0 || (y2 - y1) < 1.0 {
        return None;
    }
    let w = x2 - x1;
    let h = y2 - y1;
    let gs = dictionary! {
        "Type" => "ExtGState",
        "ca" => opacity.clamp(0.05, 1.0),
        "CA" => opacity.clamp(0.05, 1.0),
    };
    let resources = dictionary! {
        "ExtGState" => dictionary! { "GS0" => gs },
    };
    let content = format!(
        "q /GS0 gs {:.3} {:.3} {:.3} rg 0 0 {:.3} {:.3} re f Q",
        color[0], color[1], color[2], w, h
    );
    let ap_id = make_xobject(doc, [0.0, 0.0, w, h], resources, content.into_bytes());

    let quads = vec![
        Object::Real(x1), Object::Real(y2),
        Object::Real(x2), Object::Real(y2),
        Object::Real(x1), Object::Real(y1),
        Object::Real(x2), Object::Real(y1),
    ];

    Some(doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Highlight",
        "Rect" => rect_array([x1, y1, x2, y2]),
        "QuadPoints" => quads,
        "C" => color_array(color),
        "CA" => opacity,
        "F" => 4,
        "AP" => dictionary! { "N" => ap_id },
    }))
}

fn build_ink(
    doc: &mut Document,
    paths: &[Vec<[f64; 2]>],
    color: [f64; 3],
    stroke_width: f64,
) -> Option<ObjectId> {
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut ink_list: Vec<Object> = Vec::new();

    for path in paths {
        if path.is_empty() {
            continue;
        }
        let mut pts = Vec::with_capacity(path.len() * 2);
        for &[x, y] in path {
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x);
            max_y = max_y.max(y);
            pts.push(Object::Real(x));
            pts.push(Object::Real(y));
        }
        ink_list.push(Object::Array(pts));
    }
    if ink_list.is_empty() {
        return None;
    }

    let pad = stroke_width.max(1.0);
    let rect = [min_x - pad, min_y - pad, max_x + pad, max_y + pad];
    let w = (rect[2] - rect[0]).max(1.0);
    let h = (rect[3] - rect[1]).max(1.0);

    let mut content = format!(
        "q 1 J 1 j {:.3} w {:.3} {:.3} {:.3} RG ",
        stroke_width.max(0.5),
        color[0],
        color[1],
        color[2]
    );
    for path in paths {
        if let Some(&[x0, y0]) = path.first() {
            content.push_str(&format!("{:.3} {:.3} m ", x0 - rect[0], y0 - rect[1]));
            if path.len() == 1 {
                content.push_str(&format!("{:.3} {:.3} l ", x0 - rect[0] + 0.1, y0 - rect[1]));
            } else {
                for &[x, y] in &path[1..] {
                    content.push_str(&format!("{:.3} {:.3} l ", x - rect[0], y - rect[1]));
                }
            }
            content.push_str("S ");
        }
    }
    content.push('Q');

    let ap_id = make_xobject(doc, [0.0, 0.0, w, h], Dictionary::new(), content.into_bytes());
    Some(doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Ink",
        "Rect" => rect_array(rect),
        "InkList" => ink_list,
        "C" => color_array(color),
        "BS" => dictionary! { "W" => stroke_width.max(0.5) },
        "F" => 4,
        "AP" => dictionary! { "N" => ap_id },
    }))
}

fn build_rect(
    doc: &mut Document,
    rect: [f64; 4],
    color: [f64; 3],
    stroke_width: f64,
    fill_color: Option<[f64; 3]>,
) -> Option<ObjectId> {
    let [x1, y1, x2, y2] = norm_rect(rect);
    if (x2 - x1) < 1.0 || (y2 - y1) < 1.0 {
        return None;
    }
    let sw = stroke_width.max(0.5);
    let pad = sw / 2.0;
    let w = x2 - x1;
    let h = y2 - y1;
    let mut content = String::from("q ");
    if let Some(fc) = fill_color {
        content.push_str(&format!("{:.3} {:.3} {:.3} rg ", fc[0], fc[1], fc[2]));
    }
    content.push_str(&format!(
        "{:.3} w {:.3} {:.3} {:.3} RG {:.3} {:.3} {:.3} {:.3} re {} Q",
        sw,
        color[0],
        color[1],
        color[2],
        pad,
        pad,
        (w - sw).max(0.5),
        (h - sw).max(0.5),
        if fill_color.is_some() { "B" } else { "S" }
    ));
    let ap_id = make_xobject(doc, [0.0, 0.0, w, h], Dictionary::new(), content.into_bytes());

    let mut dict = dictionary! {
        "Type" => "Annot",
        "Subtype" => "Square",
        "Rect" => rect_array([x1, y1, x2, y2]),
        "C" => color_array(color),
        "BS" => dictionary! { "W" => sw },
        "F" => 4,
        "AP" => dictionary! { "N" => ap_id },
    };
    if let Some(fc) = fill_color {
        dict.set("IC", color_array(fc));
    }
    Some(doc.add_object(dict))
}

fn build_freetext(
    doc: &mut Document,
    rect: [f64; 4],
    text: &str,
    font_size: f64,
    color: [f64; 3],
    fill_color: Option<[f64; 3]>,
    fonts: &mut AnnotFonts,
) -> Option<ObjectId> {
    if text.trim().is_empty() {
        return None;
    }
    let [x1, y1, x2, y2] = norm_rect(rect);
    let w = (x2 - x1).max(20.0);
    let h = (y2 - y1).max(font_size * 1.4);
    let fs = font_size.clamp(6.0, 72.0);
    let leading = fs * 1.25;
    let use_faruma = has_divehi(text);
    let faruma_id = if use_faruma { Some(fonts.faruma(doc)) } else { None };
    let font_tag = if use_faruma { "Faruma" } else { "Helv" };

    let mut content = Vec::new();
    content.extend_from_slice(b"q ");
    if let Some(fc) = fill_color {
        content.extend_from_slice(
            format!("{:.3} {:.3} {:.3} rg 0 0 {:.3} {:.3} re f ", fc[0], fc[1], fc[2], w, h)
                .as_bytes(),
        );
    }
    content.extend_from_slice(
        format!(
            "BT /{font_tag} {fs:.2} Tf {:.3} {:.3} {:.3} rg {leading:.2} TL 2 {:.2} Td ",
            color[0],
            color[1],
            color[2],
            (h - fs).max(2.0)
        )
        .as_bytes(),
    );
    for (idx, line) in text.lines().enumerate() {
        if idx > 0 {
            content.extend_from_slice(b"T* ");
        }
        if use_faruma {
            content.extend_from_slice(&encode_faruma_line(line));
        } else {
            content.extend_from_slice(&pdf_escape_literal(line));
        }
        content.extend_from_slice(b" Tj ");
    }
    content.extend_from_slice(b"ET Q");

    let mut font_dict = dictionary! { "Helv" => fonts.helv_id };
    if let Some(fid) = faruma_id {
        font_dict.set("Faruma", fid);
    }
    let resources = dictionary! { "Font" => font_dict };
    let ap_id = make_xobject(doc, [0.0, 0.0, w, h], resources, content);
    let da = format!("/{font_tag} {fs:.2} Tf {:.3} {:.3} {:.3} rg", color[0], color[1], color[2]);

    Some(doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "FreeText",
        "Rect" => rect_array([x1, y1, x1 + w, y1 + h]),
        "Contents" => Object::string_literal(text),
        "DA" => Object::string_literal(da),
        "F" => 4,
        "AP" => dictionary! { "N" => ap_id },
    }))
}

fn build_note(
    doc: &mut Document,
    rect: [f64; 4],
    text: &str,
    color: [f64; 3],
) -> Option<ObjectId> {
    if text.trim().is_empty() {
        return None;
    }
    let [x1, y1, x2, y2] = norm_rect(rect);
    let r = [x1, y1, x2.max(x1 + 20.0), y2.max(y1 + 20.0)];
    Some(doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Text",
        "Rect" => rect_array(r),
        "Contents" => Object::string_literal(text),
        "C" => color_array(color),
        "Name" => "Comment",
        "F" => 4,
    }))
}

fn build_signature(doc: &mut Document, rect: [f64; 4], png_bytes: &[u8]) -> Option<ObjectId> {
    let [x1, y1, x2, y2] = norm_rect(rect);
    let w = (x2 - x1).max(8.0);
    let h = (y2 - y1).max(8.0);

    let img = image::load_from_memory_with_format(png_bytes, image::ImageFormat::Png).ok()?;
    let rgba = img.to_rgba8();
    let (iw, ih) = rgba.dimensions();
    if iw == 0 || ih == 0 {
        return None;
    }

    let mut rgb_raw = Vec::with_capacity((iw * ih * 3) as usize);
    let mut alpha_raw = Vec::with_capacity((iw * ih) as usize);
    for px in rgba.pixels() {
        rgb_raw.extend_from_slice(&[px[0], px[1], px[2]]);
        alpha_raw.push(px[3]);
    }

    let mut smask = Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Image",
            "Width" => iw as i64,
            "Height" => ih as i64,
            "ColorSpace" => "DeviceGray",
            "BitsPerComponent" => 8,
        },
        alpha_raw,
    );
    let _ = smask.compress();
    let smask_id = doc.add_object(smask);

    let mut img_stream = Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Image",
            "Width" => iw as i64,
            "Height" => ih as i64,
            "ColorSpace" => "DeviceRGB",
            "BitsPerComponent" => 8,
            "SMask" => smask_id,
        },
        rgb_raw,
    );
    let _ = img_stream.compress();
    let img_id = doc.add_object(img_stream);

    let resources = dictionary! {
        "XObject" => dictionary! { "ImSig" => img_id },
    };
    let content = format!("q {w:.3} 0 0 {h:.3} 0 0 cm /ImSig Do Q");
    let ap_id = make_xobject(doc, [0.0, 0.0, w, h], resources, content.into_bytes());

    Some(doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Stamp",
        "Rect" => rect_array([x1, y1, x1 + w, y1 + h]),
        "Name" => "Signature",
        "F" => 4,
        "AP" => dictionary! { "N" => ap_id },
    }))
}

fn build_stamp(
    doc: &mut Document,
    rect: [f64; 4],
    text: &str,
    color: [f64; 3],
    rounded_border: bool,
    fonts: &mut AnnotFonts,
) -> Option<ObjectId> {
    if text.trim().is_empty() {
        return None;
    }
    let [x1, y1, x2, y2] = norm_rect(rect);
    let w = (x2 - x1).max(24.0);
    let h = (y2 - y1).max(16.0);
    let use_faruma = has_divehi(text);
    let faruma_id = if use_faruma { Some(fonts.faruma(doc)) } else { None };
    let font_tag = if use_faruma { "Faruma" } else { "HelvBold" };
    let bold_id = fonts.helv_bold(doc);

    let mut content = Vec::new();
    content.extend_from_slice(b"q ");

    if rounded_border {
        let lw = (h * 0.06).clamp(1.2, 3.0);
        let p = lw / 2.0;
        let rw = (w - lw).max(2.0);
        let rh = (h - lw).max(2.0);
        let r = (rw.min(rh) * 0.22).min(12.0);
        let k = r * 0.55228475; // cubic bezier circle approximation
        let x0 = p;
        let y0 = p;
        let x_max = p + rw;
        let y_max = p + rh;
        content.extend_from_slice(
            format!(
                "{lw:.2} w {:.3} {:.3} {:.3} RG \
                 {:.2} {y0:.2} m {:.2} {y0:.2} l \
                 {:.2} {y0:.2} {x_max:.2} {:.2} {x_max:.2} {:.2} c \
                 {x_max:.2} {:.2} l \
                 {x_max:.2} {:.2} {:.2} {y_max:.2} {:.2} {y_max:.2} c \
                 {:.2} {y_max:.2} l \
                 {:.2} {y_max:.2} {x0:.2} {:.2} {x0:.2} {:.2} c \
                 {x0:.2} {:.2} l \
                 {x0:.2} {:.2} {:.2} {y0:.2} {:.2} {y0:.2} c S ",
                color[0], color[1], color[2],
                x0 + r, x_max - r,
                x_max - r + k, y0 + r - k, y0 + r,
                y_max - r,
                y_max - r + k, x_max - r + k, x_max - r,
                x0 + r,
                x0 + r - k, y_max - r + k, y_max - r,
                y0 + r,
                y0 + r - k, x0 + r - k, x0 + r,
            )
            .as_bytes(),
        );
    }

    let char_count = text.chars().count().max(1) as f64;
    let fs_by_h = h * 0.52;
    let fs_by_w = (w * 0.82) / (char_count * 0.56);
    let fs = fs_by_h.min(fs_by_w).clamp(7.0, 48.0);
    let est_text_w = char_count * fs * 0.54;
    let tx = ((w - est_text_w) * 0.5).max(4.0);
    let ty = ((h - fs * 0.72) * 0.5).max(2.0);

    content.extend_from_slice(
        format!(
            "BT /{font_tag} {fs:.2} Tf {:.3} {:.3} {:.3} rg {tx:.2} {ty:.2} Td ",
            color[0], color[1], color[2]
        )
        .as_bytes(),
    );
    if use_faruma {
        content.extend_from_slice(&encode_faruma_line(text));
    } else {
        content.extend_from_slice(&pdf_escape_literal(text));
    }
    content.extend_from_slice(b" Tj ET Q");

    let mut font_dict = dictionary! { "Helv" => fonts.helv_id, "HelvBold" => bold_id };
    if let Some(fid) = faruma_id {
        font_dict.set("Faruma", fid);
    }
    let resources = dictionary! { "Font" => font_dict };
    let ap_id = make_xobject(doc, [0.0, 0.0, w, h], resources, content);

    Some(doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Stamp",
        "Rect" => rect_array([x1, y1, x1 + w, y1 + h]),
        "Contents" => Object::string_literal(text),
        "C" => color_array(color),
        "F" => 4,
        "AP" => dictionary! { "N" => ap_id },
    }))
}

// ---------------------------------------------------------------------------
// AcroForm Filling
// ---------------------------------------------------------------------------

struct FieldMeta {
    name: String,
    ft: Option<Vec<u8>>,
    root_id: ObjectId,
    /// The dictionary that owns `/V` (the widget itself if merged, else its `/Parent`).
    value_id: ObjectId,
}

fn decode_pdf_string(obj: &Object) -> Option<String> {
    match obj {
        Object::String(bytes, _) => Some(lopdf::decode_text_string(obj).unwrap_or_else(|_| {
            String::from_utf8_lossy(bytes).into_owned()
        })),
        _ => None,
    }
}

fn resolve_widget_meta(doc: &Document, widget_id: ObjectId) -> Option<FieldMeta> {
    let mut parts: Vec<String> = Vec::new();
    let mut cur = widget_id;
    let mut root_id = widget_id;
    let mut ft: Option<Vec<u8>> = None;
    let mut value_id: Option<ObjectId> = None;

    for _ in 0..16 {
        let dict = doc.get_dictionary(cur).ok()?;
        if let Some(t) = dict.get(b"T").ok().and_then(decode_pdf_string) {
            parts.push(t);
            if value_id.is_none() {
                value_id = Some(cur);
            }
        }
        if ft.is_none() {
            if let Ok(f) = dict.get(b"FT").and_then(Object::as_name) {
                ft = Some(f.to_vec());
            }
        }
        root_id = cur;
        match dict.get(b"Parent").and_then(Object::as_reference) {
            Ok(pid) => cur = pid,
            Err(_) => break,
        }
    }

    if parts.is_empty() {
        return None;
    }
    parts.reverse();
    Some(FieldMeta {
        name: parts.join("."),
        ft,
        root_id,
        value_id: value_id.unwrap_or(widget_id),
    })
}

fn widget_rect_size(doc: &Document, widget_id: ObjectId) -> (f64, f64) {
    let Ok(dict) = doc.get_dictionary(widget_id) else {
        return (120.0, 20.0);
    };
    let Ok(arr) = dict.get(b"Rect").and_then(Object::as_array) else {
        return (120.0, 20.0);
    };
    if arr.len() < 4 {
        return (120.0, 20.0);
    }
    let f = |o: &Object| o.as_float_f64().unwrap_or(0.0);
    let w = (f(&arr[2]) - f(&arr[0])).abs().max(4.0);
    let h = (f(&arr[3]) - f(&arr[1])).abs().max(4.0);
    (w, h)
}

fn widget_on_state(doc: &Document, widget_id: ObjectId) -> Vec<u8> {
    if let Ok(dict) = doc.get_dictionary(widget_id) {
        if let Ok(ap) = dict.get_deref(b"AP", doc).and_then(Object::as_dict) {
            if let Ok(n) = ap.get_deref(b"N", doc).and_then(Object::as_dict) {
                for (k, _) in n.iter() {
                    if k.as_slice() != b"Off" {
                        return k.clone();
                    }
                }
            }
        }
    }
    b"Yes".to_vec()
}

fn make_text_ap(
    doc: &mut Document,
    w: f64,
    h: f64,
    text: &str,
    font_size: f64,
    helv_id: ObjectId,
    faruma_id: Option<ObjectId>,
    multiline: bool,
) -> ObjectId {
    let use_faruma = has_divehi(text) && faruma_id.is_some();
    let font_tag = if use_faruma { "Faruma" } else { "Helv" };
    let fs = font_size.clamp(6.0, 72.0);
    let leading = fs * 1.2;
    let y_start = if multiline { (h - fs - 2.0).max(2.0) } else { ((h - fs) * 0.5 + 2.0).max(2.0) };
    let mut content = Vec::new();
    content.extend_from_slice(
        format!("/Tx BMC q 0 0 {w:.2} {h:.2} re W n BT /{font_tag} {fs:.2} Tf 0 g {leading:.2} TL 3 {y_start:.2} Td ").as_bytes(),
    );
    for (idx, line) in text.lines().enumerate() {
        if idx > 0 {
            content.extend_from_slice(b"T* ");
        }
        if use_faruma {
            content.extend_from_slice(&encode_faruma_line(line));
        } else {
            content.extend_from_slice(&pdf_escape_literal(line));
        }
        content.extend_from_slice(b" Tj ");
    }
    content.extend_from_slice(b"ET Q EMC");
    let mut font_dict = dictionary! { "Helv" => helv_id };
    if let Some(fid) = faruma_id {
        font_dict.set("Faruma", fid);
    }
    let resources = dictionary! { "Font" => font_dict };
    make_xobject(doc, [0.0, 0.0, w, h], resources, content)
}

fn ensure_checkbox_ap(doc: &mut Document, widget_id: ObjectId, on_name: &[u8], w: f64, h: f64) {
    let has_n_dict = doc
        .get_dictionary(widget_id)
        .ok()
        .and_then(|d| d.get_deref(b"AP", doc).ok())
        .and_then(|o| o.as_dict().ok())
        .and_then(|ap| ap.get_deref(b"N", doc).ok())
        .map(|n| matches!(n, Object::Dictionary(_)))
        .unwrap_or(false);
    if has_n_dict {
        return;
    }
    let off_ap = make_xobject(doc, [0.0, 0.0, w, h], Dictionary::new(), Vec::new());
    let check = format!(
        "q 1.5 w 0 0 0 RG {:.2} {:.2} m {:.2} {:.2} l {:.2} {:.2} l S Q",
        w * 0.2,
        h * 0.5,
        w * 0.42,
        h * 0.25,
        w * 0.82,
        h * 0.78
    );
    let on_ap = make_xobject(doc, [0.0, 0.0, w, h], Dictionary::new(), check.into_bytes());
    let mut n_dict = Dictionary::new();
    n_dict.set(on_name.to_vec(), on_ap);
    n_dict.set("Off", off_ap);
    if let Ok(Object::Dictionary(d)) = doc.get_object_mut(widget_id) {
        d.set("AP", dictionary! { "N" => n_dict });
    }
}

/// Applies `form_values` to widget annotations in `doc`, generates `/AP /N`
/// appearances for filled fields, and rebuilds `/Catalog /AcroForm`.
pub fn apply_forms(
    doc: &mut Document,
    sources: &HashMap<String, &Document>,
    form_values: &HashMap<String, FormValue>,
    default_font_size: f64,
    field_font_sizes: &HashMap<String, f64>,
) {
    let default_fs = default_font_size.clamp(6.0, 72.0);
    let helv_id = ensure_helv_font(doc);
    let needs_faruma = form_values.values().any(|v| match v {
        FormValue::Text(s) => has_divehi(s),
        FormValue::Multi(items) => items.iter().any(|s| has_divehi(s)),
        FormValue::Bool(_) => false,
    });
    let faruma_id = if needs_faruma { Some(embed_faruma_font(doc)) } else { None };
    let page_ids: Vec<ObjectId> = doc.get_pages().into_values().collect();
    let mut root_fields: Vec<ObjectId> = Vec::new();
    let mut seen_roots: HashSet<ObjectId> = HashSet::new();

    for page_id in page_ids {
        let annot_ids: Vec<ObjectId> = {
            let Ok(page) = doc.get_dictionary(page_id) else { continue };
            let Ok(annots) = page.get_deref(b"Annots", doc).and_then(Object::as_array) else {
                continue;
            };
            annots.iter().filter_map(|o| o.as_reference().ok()).collect()
        };

        for widget_id in annot_ids {
            let is_widget = doc
                .get_dictionary(widget_id)
                .ok()
                .map(|d| d.get(b"Subtype").and_then(Object::as_name).ok() == Some(b"Widget".as_slice()))
                .unwrap_or(false);
            if !is_widget {
                continue;
            }
            let Some(meta) = resolve_widget_meta(doc, widget_id) else { continue };
            if seen_roots.insert(meta.root_id) {
                root_fields.push(meta.root_id);
            }
            let Some(val) = form_values.get(&meta.name) else { continue };

            let (w, h) = widget_rect_size(doc, widget_id);
            let ft = meta.ft.as_deref().unwrap_or(b"Tx");
            match (ft, val) {
                (b"Btn", FormValue::Bool(checked)) => {
                    let on_name = widget_on_state(doc, widget_id);
                    ensure_checkbox_ap(doc, widget_id, &on_name, w, h);
                    let state = if *checked { on_name } else { b"Off".to_vec() };
                    if let Ok(Object::Dictionary(d)) = doc.get_object_mut(meta.value_id) {
                        d.set("V", Object::Name(state.clone()));
                    }
                    if let Ok(Object::Dictionary(d)) = doc.get_object_mut(widget_id) {
                        d.set("AS", Object::Name(state));
                    }
                }
                (b"Btn", FormValue::Text(choice)) => {
                    let on_name = widget_on_state(doc, widget_id);
                    let selected = on_name == choice.as_bytes();
                    let state = if selected { on_name } else { b"Off".to_vec() };
                    if let Ok(Object::Dictionary(d)) = doc.get_object_mut(meta.value_id) {
                        d.set("V", Object::Name(choice.as_bytes().to_vec()));
                    }
                    if let Ok(Object::Dictionary(d)) = doc.get_object_mut(widget_id) {
                        d.set("AS", Object::Name(state));
                    }
                }
                (b"Ch", FormValue::Multi(items)) => {
                    let arr: Vec<Object> = items.iter().map(|s| Object::string_literal(s.as_str())).collect();
                    if let Ok(Object::Dictionary(d)) = doc.get_object_mut(meta.value_id) {
                        d.set("V", arr);
                    }
                    let summary = items.join(", ");
                    let fs = field_font_sizes.get(&meta.name).copied().unwrap_or(default_fs);
                    let ap_id = make_text_ap(doc, w, h, &summary, fs, helv_id, faruma_id, false);
                    if let Ok(Object::Dictionary(d)) = doc.get_object_mut(widget_id) {
                        d.set("AP", dictionary! { "N" => ap_id });
                    }
                }
                (_, FormValue::Text(text)) => {
                    let ff = doc
                        .get_dictionary(meta.value_id)
                        .ok()
                        .and_then(|d| d.get(b"Ff").and_then(Object::as_i64).ok())
                        .unwrap_or(0);
                    let multiline = (ff & (1 << 12)) != 0;
                    let fs = field_font_sizes.get(&meta.name).copied().unwrap_or(default_fs).clamp(6.0, 72.0);
                    let font_tag = if has_divehi(text) { "Faruma" } else { "Helv" };
                    if let Ok(Object::Dictionary(d)) = doc.get_object_mut(meta.value_id) {
                        d.set("V", Object::string_literal(text.as_str()));
                        d.set("DA", Object::string_literal(format!("/{font_tag} {fs:.1} Tf 0 g")));
                    }
                    let ap_id = make_text_ap(doc, w, h, text, fs, helv_id, faruma_id, multiline);
                    if let Ok(Object::Dictionary(d)) = doc.get_object_mut(widget_id) {
                        d.set("AP", dictionary! { "N" => ap_id });
                    }
                }
                _ => {}
            }
        }
    }

    if root_fields.is_empty() {
        return;
    }

    let mut dr_fonts = dictionary! { "Helv" => helv_id };
    if let Some(fid) = faruma_id {
        dr_fonts.set("Faruma", fid);
    }

    let mut acro = dictionary! {
        "Fields" => root_fields.into_iter().map(Object::Reference).collect::<Vec<_>>(),
        "NeedAppearances" => true,
        "DA" => Object::string_literal(format!("/Helv {default_fs:.1} Tf 0 g")),
        "DR" => dictionary! { "Font" => dr_fonts },
    };

    // Preserve SigFlags if any source had AcroForm.
    for src in sources.values() {
        if let Ok(cat) = src.catalog() {
            if let Ok(src_acro) = cat.get_deref(b"AcroForm", src).and_then(Object::as_dict) {
                if let Ok(flags) = src_acro.get(b"SigFlags") {
                    acro.set("SigFlags", flags.clone());
                }
                break;
            }
        }
    }

    let acro_id = doc.add_object(acro);
    if let Ok(cat_id) = doc.trailer.get(b"Root").and_then(Object::as_reference) {
        if let Ok(Object::Dictionary(cat)) = doc.get_object_mut(cat_id) {
            cat.set("AcroForm", acro_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdf::compose::{compose, serialize, tests::sample_doc, PageSpec};

    #[test]
    fn annotations_and_forms_roundtrip() {
        let mut src = sample_doc(1, "Form");
        let page_id = *src.get_pages().values().next().unwrap();
        let widget_id = src.add_object(dictionary! {
            "Type" => "Annot",
            "Subtype" => "Widget",
            "FT" => "Tx",
            "T" => Object::string_literal("fullName"),
            "Rect" => rect_array([72.0, 600.0, 300.0, 624.0]),
            "P" => page_id,
        });
        src.get_object_mut(page_id)
            .unwrap()
            .as_dict_mut()
            .unwrap()
            .set("Annots", vec![Object::Reference(widget_id)]);

        let sources = HashMap::from([("s".to_string(), &src)]);
        let pages = vec![PageSpec::Pdf {
            source: "s".into(),
            index: 0,
            rotation: 0,
            annotations: vec![
                PageAnnotation::Highlight {
                    rect: [70.0, 700.0, 220.0, 725.0],
                    color: [1.0, 0.9, 0.2],
                    opacity: 0.35,
                },
                PageAnnotation::Ink {
                    paths: vec![vec![[100.0, 500.0], [150.0, 520.0], [180.0, 490.0]]],
                    color: [0.9, 0.1, 0.1],
                    stroke_width: 2.5,
                },
                PageAnnotation::Text {
                    rect: [72.0, 400.0, 250.0, 430.0],
                    text: "Approved".into(),
                    font_size: 14.0,
                    color: [0.1, 0.1, 0.1],
                    fill_color: None,
                },
            ],
        }];

        let mut out = compose(&sources, &pages, &|_, _| {}).unwrap();
        let forms = HashMap::from([("fullName".to_string(), FormValue::Text("Ada Lovelace".into()))]);
        apply_forms(&mut out, &sources, &forms, 12.0, &HashMap::new());

        let bytes = serialize(&mut out).unwrap();
        let reloaded = Document::load_mem(&bytes).unwrap();
        let out_page = *reloaded.get_pages().values().next().unwrap();
        let annots = reloaded
            .get_dictionary(out_page)
            .unwrap()
            .get_deref(b"Annots", &reloaded)
            .unwrap()
            .as_array()
            .unwrap();
        // 1 form widget + 3 user annotations
        assert_eq!(annots.len(), 4);
        assert!(reloaded.catalog().unwrap().has(b"AcroForm"));
    }
}
