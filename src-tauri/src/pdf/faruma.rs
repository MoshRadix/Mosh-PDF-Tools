//! Bundled Faruma TrueType font for Divehi (Thaana U+0780..U+07BF) PDF rendering.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream, StringFormat};

const FARUMA_TTF: &[u8] = include_bytes!("../../../public/fonts/Faruma.ttf");

/// Returns true if `text` contains any Thaana (Divehi) character.
pub fn has_divehi(text: &str) -> bool {
    text.chars().any(is_thaana)
}

fn is_thaana(c: char) -> bool {
    ('\u{0780}'..='\u{07BF}').contains(&c)
}

fn u16_be(b: &[u8], off: usize) -> u16 {
    u16::from_be_bytes([b[off], b[off + 1]])
}

fn i16_be(b: &[u8], off: usize) -> i16 {
    i16::from_be_bytes([b[off], b[off + 1]])
}

fn u32_be(b: &[u8], off: usize) -> u32 {
    u32::from_be_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}

struct TtfMetrics {
    units_per_em: u16,
    ascent: i16,
    descent: i16,
    bbox: [i16; 4],
    num_h_metrics: u16,
    hmtx_off: usize,
    cmap: BTreeMap<u16, u16>,
}

fn find_table<'a>(ttf: &'a [u8], tag: &[u8; 4]) -> Option<&'a [u8]> {
    let num_tables = u16_be(ttf, 4) as usize;
    for i in 0..num_tables {
        let rec = 12 + i * 16;
        if &ttf[rec..rec + 4] == tag {
            let off = u32_be(ttf, rec + 8) as usize;
            let len = u32_be(ttf, rec + 12) as usize;
            return ttf.get(off..off + len);
        }
    }
    None
}

fn parse_cmap_format4(sub: &[u8]) -> BTreeMap<u16, u16> {
    let mut map = BTreeMap::new();
    let seg_count = (u16_be(sub, 6) / 2) as usize;
    let end_off = 14;
    let start_off = end_off + seg_count * 2 + 2;
    let delta_off = start_off + seg_count * 2;
    let range_off = delta_off + seg_count * 2;

    for i in 0..seg_count {
        let end = u16_be(sub, end_off + i * 2);
        let start = u16_be(sub, start_off + i * 2);
        let delta = i16_be(sub, delta_off + i * 2);
        let ro = u16_be(sub, range_off + i * 2);
        if start == 0xFFFF && end == 0xFFFF {
            break;
        }
        for c in start..=end {
            let gid = if ro == 0 {
                (c as i32 + delta as i32) as u16
            } else {
                let addr = range_off + i * 2 + ro as usize + (c - start) as usize * 2;
                let g = sub.get(addr..addr + 2).map(|s| u16_be(s, 0)).unwrap_or(0);
                if g == 0 { 0 } else { (g as i32 + delta as i32) as u16 }
            };
            if gid != 0 {
                map.insert(c, gid);
            }
        }
    }
    map
}

fn parse_metrics() -> TtfMetrics {
    let head = find_table(FARUMA_TTF, b"head").expect("head table");
    let hhea = find_table(FARUMA_TTF, b"hhea").expect("hhea table");
    let cmap_tbl = find_table(FARUMA_TTF, b"cmap").expect("cmap table");

    let num_tables = u16_be(FARUMA_TTF, 4) as usize;
    let mut hmtx_off = 0;
    for i in 0..num_tables {
        let rec = 12 + i * 16;
        if &FARUMA_TTF[rec..rec + 4] == b"hmtx" {
            hmtx_off = u32_be(FARUMA_TTF, rec + 8) as usize;
            break;
        }
    }

    let mut cmap = BTreeMap::new();
    let num_sub = u16_be(cmap_tbl, 2) as usize;
    for i in 0..num_sub {
        let rec = 4 + i * 8;
        let off = u32_be(cmap_tbl, rec + 4) as usize;
        if u16_be(cmap_tbl, off) == 4 {
            cmap = parse_cmap_format4(&cmap_tbl[off..]);
            break;
        }
    }

    TtfMetrics {
        units_per_em: u16_be(head, 18),
        bbox: [i16_be(head, 36), i16_be(head, 38), i16_be(head, 40), i16_be(head, 42)],
        ascent: i16_be(hhea, 4),
        descent: i16_be(hhea, 6),
        num_h_metrics: u16_be(hhea, 34),
        hmtx_off,
        cmap,
    }
}

impl TtfMetrics {
    fn glyph_width_1000(&self, gid: u16) -> i64 {
        let idx = (gid as usize).min(self.num_h_metrics.saturating_sub(1) as usize);
        let aw = u16_be(FARUMA_TTF, self.hmtx_off + idx * 4) as i64;
        aw * 1000 / self.units_per_em.max(1) as i64
    }
}

struct CachedFaruma {
    metrics: TtfMetrics,
    font_bbox: [i64; 4],
    ascent: i64,
    descent: i64,
    widths: Vec<Object>,
    compressed_ttf: Vec<u8>,
    ttf_compressed: bool,
    tounicode_bytes: Vec<u8>,
    tounicode_compressed: bool,
}

static FARUMA_CACHE: OnceLock<CachedFaruma> = OnceLock::new();

fn cache() -> &'static CachedFaruma {
    FARUMA_CACHE.get_or_init(|| {
        let m = parse_metrics();
        let scale = |v: i16| v as i64 * 1000 / m.units_per_em.max(1) as i64;

        let mut gid_widths: BTreeMap<u16, i64> = BTreeMap::new();
        for &gid in m.cmap.values() {
            gid_widths.entry(gid).or_insert_with(|| m.glyph_width_1000(gid));
        }
        let mut widths: Vec<Object> = Vec::with_capacity(gid_widths.len() * 2);
        for (gid, w) in &gid_widths {
            widths.push((*gid as i64).into());
            widths.push(vec![Object::Integer(*w)].into());
        }

        let mut font_stream = Stream::new(
            dictionary! { "Length1" => FARUMA_TTF.len() as i64 },
            FARUMA_TTF.to_vec(),
        );
        let ttf_compressed = font_stream.compress().is_ok() && font_stream.is_compressed();

        let mut tounicode = String::from(
            "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n\
             /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
             /CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n\
             1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n",
        );
        let pairs: Vec<(u16, u16)> = m.cmap.iter().map(|(&ch, &gid)| (gid, ch)).collect();
        for chunk in pairs.chunks(100) {
            tounicode.push_str(&format!("{} beginbfchar\n", chunk.len()));
            for &(gid, ch) in chunk {
                tounicode.push_str(&format!("<{gid:04X}> <{ch:04X}>\n"));
            }
            tounicode.push_str("endbfchar\n");
        }
        tounicode.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");
        let mut tu_stream = Stream::new(Dictionary::new(), tounicode.into_bytes());
        let tounicode_compressed = tu_stream.compress().is_ok() && tu_stream.is_compressed();

        CachedFaruma {
            font_bbox: [
                scale(m.bbox[0]),
                scale(m.bbox[1]),
                scale(m.bbox[2]),
                scale(m.bbox[3]),
            ],
            ascent: scale(m.ascent),
            descent: scale(m.descent),
            metrics: m,
            widths,
            compressed_ttf: font_stream.content,
            ttf_compressed,
            tounicode_bytes: tu_stream.content,
            tounicode_compressed,
        }
    })
}

/// Embeds the bundled Faruma TrueType font as a Type0 Identity-H PDF font.
pub fn embed_faruma_font(doc: &mut Document) -> ObjectId {
    let c = cache();

    let mut ff_dict = dictionary! { "Length1" => FARUMA_TTF.len() as i64 };
    if c.ttf_compressed {
        ff_dict.set("Filter", "FlateDecode");
    }
    let mut font_stream = Stream::new(ff_dict, c.compressed_ttf.clone());
    font_stream.allows_compression = false;
    let font_file_id = doc.add_object(font_stream);

    let desc_id = doc.add_object(dictionary! {
        "Type" => "FontDescriptor",
        "FontName" => "Faruma",
        "Flags" => 32,
        "FontBBox" => c.font_bbox.iter().copied().map(Object::Integer).collect::<Vec<_>>(),
        "ItalicAngle" => 0,
        "Ascent" => c.ascent,
        "Descent" => c.descent,
        "CapHeight" => c.ascent,
        "StemV" => 80,
        "FontFile2" => font_file_id,
    });

    let cid_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "CIDFontType2",
        "BaseFont" => "Faruma",
        "CIDSystemInfo" => dictionary! {
            "Registry" => Object::string_literal("Adobe"),
            "Ordering" => Object::string_literal("Identity"),
            "Supplement" => 0,
        },
        "FontDescriptor" => desc_id,
        "DW" => 600,
        "W" => c.widths.clone(),
        "CIDToGIDMap" => "Identity",
    });

    let mut tu_dict = Dictionary::new();
    if c.tounicode_compressed {
        tu_dict.set("Filter", "FlateDecode");
    }
    let mut tounicode_stream = Stream::new(tu_dict, c.tounicode_bytes.clone());
    tounicode_stream.allows_compression = false;
    let tounicode_id = doc.add_object(tounicode_stream);

    doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type0",
        "BaseFont" => "Faruma",
        "Encoding" => "Identity-H",
        "DescendantFonts" => vec![Object::Reference(cid_id)],
        "ToUnicode" => tounicode_id,
    })
}

/// Reorders a line containing Divehi (RTL) into visual left-to-right order for
/// PDF `Tj` drawing (keeps embedded LTR number/Latin runs in LTR order).
fn visual_rtl_order(line: &str) -> Vec<char> {
    let chars: Vec<char> = line.chars().collect();
    let mut out = Vec::with_capacity(chars.len());
    let mut i = chars.len();
    while i > 0 {
        let c = chars[i - 1];
        if c.is_ascii_alphanumeric() {
            let end = i;
            while i > 0 && (chars[i - 1].is_ascii_alphanumeric() || matches!(chars[i - 1], '.' | ',' | '-' | '/' | ':')) {
                i -= 1;
            }
            out.extend_from_slice(&chars[i..end]);
        } else {
            out.push(c);
            i -= 1;
        }
    }
    out
}

/// Encodes `line` as a PDF hex string of Identity-H glyph IDs (in visual RTL order).
pub fn encode_faruma_line(line: &str) -> Vec<u8> {
    let m = &cache().metrics;
    let mut out = Vec::with_capacity(line.len() * 4 + 2);
    out.push(b'<');
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    for ch in visual_rtl_order(line) {
        let code = ch as u32;
        let gid = if code <= 0xFFFF {
            m.cmap.get(&(code as u16)).copied().unwrap_or(0)
        } else {
            0
        };
        let [hi, lo] = gid.to_be_bytes();
        out.push(HEX[(hi >> 4) as usize]);
        out.push(HEX[(hi & 0x0f) as usize]);
        out.push(HEX[(lo >> 4) as usize]);
        out.push(HEX[(lo & 0x0f) as usize]);
    }
    out.push(b'>');
    out
}

#[allow(dead_code)]
pub fn _string_format_hex(bytes: Vec<u8>) -> Object {
    Object::String(bytes, StringFormat::Hexadecimal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn faruma_detects_divehi_and_maps_glyphs() {
        assert!(has_divehi("ދިވެހި"));
        assert!(!has_divehi("Hello 123"));
        let encoded = encode_faruma_line("ދިވެހި");
        let s = std::str::from_utf8(&encoded).unwrap();
        assert!(s.starts_with('<') && s.ends_with('>'));
        assert!(!s.contains("0000"), "expected mapped Thaana glyphs, got {s}");
    }
}
