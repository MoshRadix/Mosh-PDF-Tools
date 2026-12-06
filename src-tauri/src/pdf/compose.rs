//! The page-composition engine.
//!
//! Every structural edit the app performs — deleting pages, inserting pages
//! (from another PDF or blank), reordering, rotating and merging whole files —
//! reduces to one operation: *build a new document from an ordered list of page
//! specs that point into one or more already-loaded source documents*.
//!
//! Instead of cloning and renumbering complete source documents (which drags
//! along every unused object), the composer performs a reachability-driven deep
//! copy: it starts from each requested page and copies only the objects that
//! page actually references (content streams, fonts, images, annotations...),
//! remapping object ids on the fly. References that would escape back into a
//! source page tree (`/Parent`, link destinations, annotation `/P` entries) are
//! redirected to the corresponding output page or nulled out when that page is
//! not part of the result.

use std::collections::HashMap;
use std::io::{self, Write};

use lopdf::{Dictionary, Document, Object, ObjectId, Stream};
use rayon::prelude::*;
use serde::Deserialize;

use super::annotate::{append_page_annotations, AnnotFonts, PageAnnotation};

/// Attributes a page can inherit from its ancestors in the page tree
/// (PDF 32000-1:2008, table 30).
const INHERITABLE: [&[u8]; 4] = [b"Resources", b"MediaBox", b"CropBox", b"Rotate"];

/// Default page size (A4 portrait, in PDF points) for blank pages.
pub const A4: (f32, f32) = (595.276, 841.89);

/// One page of the document being composed.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PageSpec {
    /// Page `index` (0-based) of the loaded source `source`.
    Pdf {
        source: String,
        index: u32,
        #[serde(default)]
        rotation: i32,
        #[serde(default)]
        annotations: Vec<PageAnnotation>,
    },
    /// A blank page of the given size in PDF points.
    Blank {
        width: f32,
        height: f32,
        #[serde(default)]
        rotation: i32,
        #[serde(default)]
        annotations: Vec<PageAnnotation>,
    },
}

impl PageSpec {
    pub fn annotations(&self) -> &[PageAnnotation] {
        match self {
            PageSpec::Pdf { annotations, .. } | PageSpec::Blank { annotations, .. } => annotations,
        }
    }
}

/// Reports progress as `(current, total)`.
pub type Progress<'a> = &'a (dyn Fn(u32, u32) + Sync);

/// Normalises any multiple of 90 into `0..360`.
fn normalize_rotation(deg: i64) -> i64 {
    ((deg % 360) + 360) % 360
}

fn is_page_tree_node(obj: &Object) -> bool {
    match obj {
        Object::Dictionary(d) => d.has_type(b"Page") || d.has_type(b"Pages"),
        _ => false,
    }
}

/// Per-source copy context: maps object ids of one source into the output.
struct Copier<'a> {
    src: &'a Document,
    /// Source page id -> output page id (first occurrence of that page).
    page_map: HashMap<ObjectId, ObjectId>,
    /// Source object id -> output object id for every other copied object.
    map: HashMap<ObjectId, ObjectId>,
    /// Objects allocated in the output but not yet copied.
    queue: Vec<(ObjectId, ObjectId)>,
}

impl<'a> Copier<'a> {
    fn new(src: &'a Document) -> Self {
        Self { src, page_map: HashMap::new(), map: HashMap::new(), queue: Vec::new() }
    }

    fn map_ref(&mut self, out: &mut Document, id: ObjectId) -> Object {
        if let Some(&n) = self.page_map.get(&id) {
            return Object::Reference(n);
        }
        if let Some(&n) = self.map.get(&id) {
            return Object::Reference(n);
        }
        match self.src.get_object(id) {
            // A page (or page-tree node) that is not part of the output: drop the link.
            Ok(obj) if is_page_tree_node(obj) => Object::Null,
            Ok(_) => {
                let n = out.new_object_id();
                self.map.insert(id, n);
                self.queue.push((id, n));
                Object::Reference(n)
            }
            Err(_) => Object::Null,
        }
    }

    fn transform(&mut self, out: &mut Document, obj: &Object) -> Object {
        match obj {
            Object::Reference(id) => self.map_ref(out, *id),
            Object::Array(items) => Object::Array(items.iter().map(|o| self.transform(out, o)).collect()),
            Object::Dictionary(d) => Object::Dictionary(self.transform_dict(out, d)),
            Object::Stream(s) => {
                let dict = self.transform_dict(out, &s.dict);
                let mut stream = Stream::new(dict, s.content.clone()).with_compression(s.allows_compression);
                stream.start_position = None;
                Object::Stream(stream)
            }
            other => other.clone(),
        }
    }

    fn transform_dict(&mut self, out: &mut Document, d: &Dictionary) -> Dictionary {
        let mut nd = Dictionary::new();
        for (k, v) in d.iter() {
            nd.set(k.clone(), self.transform(out, v));
        }
        nd
    }

    /// Copies every object queued so far (iteratively, so deep reference
    /// chains can never overflow the stack).
    fn drain(&mut self, out: &mut Document) {
        while let Some((old, new)) = self.queue.pop() {
            let src = self.src;
            let obj = match src.get_object(old) {
                Ok(o) => self.transform(out, o),
                Err(_) => Object::Null,
            };
            out.objects.insert(new, obj);
        }
    }
}

/// Builds the page dictionary of `page_id`, pulling inherited attributes down
/// from the page tree so the page is self-contained.
fn flattened_page_dict(src: &Document, page_id: ObjectId) -> Result<Dictionary, String> {
    let mut dict = src
        .get_dictionary(page_id)
        .map_err(|e| format!("page object {page_id:?} is unreadable: {e}"))?
        .clone();

    let mut parent = dict.get(b"Parent").and_then(Object::as_reference).ok();
    let mut guard = 0;
    while let Some(pid) = parent {
        guard += 1;
        if guard > 64 {
            break; // malformed (cyclic) page tree
        }
        let Ok(node) = src.get_dictionary(pid) else { break };
        for key in INHERITABLE {
            if !dict.has(key) {
                if let Ok(v) = node.get(key) {
                    dict.set(key.to_vec(), v.clone());
                }
            }
        }
        parent = node.get(b"Parent").and_then(Object::as_reference).ok();
    }

    dict.remove(b"Parent");
    // Article beads point into document-level thread structures we don't copy.
    dict.remove(b"B");

    // A page must have a MediaBox; fall back to A4 if the source is broken.
    if !dict.has(b"MediaBox") {
        dict.set(
            "MediaBox",
            vec![0.into(), 0.into(), Object::Real(A4.0 as f64), Object::Real(A4.1 as f64)],
        );
    }
    if !dict.has(b"Resources") {
        dict.set("Resources", Dictionary::new());
    }
    Ok(dict)
}

fn effective_rotation(dict: &Dictionary, src: &Document, extra: i32) -> i64 {
    let base = dict
        .get(b"Rotate")
        .ok()
        .and_then(|o| src.dereference(o).ok())
        .and_then(|(_, o)| o.as_i64().ok())
        .unwrap_or(0);
    normalize_rotation(base + extra as i64)
}

/// Composes a brand-new document from `pages`.
///
/// `sources` maps a source id (as used in [`PageSpec::Pdf`]) to a loaded document.
pub fn compose(
    sources: &HashMap<String, &Document>,
    pages: &[PageSpec],
    progress: Progress,
) -> Result<Document, String> {
    compose_with_signatures(sources, pages, &HashMap::new(), progress)
}

/// Composes a brand-new document from `pages`, resolving any placed PNG
/// signatures from `signatures`.
pub fn compose_with_signatures(
    sources: &HashMap<String, &Document>,
    pages: &[PageSpec],
    signatures: &HashMap<String, Vec<u8>>,
    progress: Progress,
) -> Result<Document, String> {
    if pages.is_empty() {
        return Err("The document must contain at least one page.".into());
    }

    // Highest PDF version among the sources (but at least 1.5 — we write object streams).
    let mut version = String::from("1.5");
    for doc in sources.values() {
        if doc.version.as_str() > version.as_str() && doc.version.len() <= 3 {
            version = doc.version.clone();
        }
    }

    let mut out = Document::with_version(version);
    let pages_id = out.new_object_id();

    // Resolve page ids (index -> object id) per source once.
    let mut page_ids: HashMap<&str, Vec<ObjectId>> = HashMap::new();
    for (id, doc) in sources {
        page_ids.insert(id.as_str(), doc.get_pages().into_values().collect());
    }

    // Pass 1: allocate an output id for every page so cross-page references
    // (links, annotation /P) resolve correctly regardless of order.
    let mut copiers: HashMap<&str, Copier> = HashMap::new();
    let mut kids: Vec<ObjectId> = Vec::with_capacity(pages.len());
    // (output page id, source id, source page id) for the pages we still have to copy.
    let mut pending: Vec<(ObjectId, Option<(&str, ObjectId)>, &PageSpec)> = Vec::with_capacity(pages.len());

    for spec in pages {
        let new_id = out.new_object_id();
        kids.push(new_id);
        match spec {
            PageSpec::Pdf { source, index, .. } => {
                let doc = sources
                    .get(source)
                    .ok_or_else(|| format!("Source document '{source}' is not loaded."))?;
                let ids = &page_ids[source.as_str()];
                let page_id = *ids.get(*index as usize).ok_or_else(|| {
                    format!("Page {} does not exist in source ({} pages).", index + 1, ids.len())
                })?;
                let copier = copiers.entry(source.as_str()).or_insert_with(|| Copier::new(doc));
                copier.page_map.entry(page_id).or_insert(new_id);
                pending.push((new_id, Some((source.as_str(), page_id)), spec));
            }
            PageSpec::Blank { .. } => pending.push((new_id, None, spec)),
        }
    }

    // Pass 2: copy each page and everything it references.
    let mut annot_fonts = AnnotFonts::new(&mut out);
    let total = pending.len() as u32;
    for (i, (new_id, origin, spec)) in pending.into_iter().enumerate() {
        let page_obj = match (origin, spec) {
            (Some((sid, page_id)), PageSpec::Pdf { rotation, .. }) => {
                let copier = copiers.get_mut(sid).expect("copier exists");
                let src = copier.src;
                let mut dict = flattened_page_dict(src, page_id)?;
                let rot = effective_rotation(&dict, src, *rotation);
                dict.remove(b"Rotate");
                let mut nd = copier.transform_dict(&mut out, &dict);
                if rot != 0 {
                    nd.set("Rotate", rot);
                }
                nd.set("Parent", pages_id);
                copier.drain(&mut out);
                nd
            }
            (_, PageSpec::Blank { width, height, rotation, .. }) => {
                let w = if *width > 1.0 { *width } else { A4.0 };
                let h = if *height > 1.0 { *height } else { A4.1 };
                let mut d = Dictionary::new();
                d.set("Type", "Page");
                d.set("Parent", pages_id);
                d.set("MediaBox", vec![0.into(), 0.into(), Object::Real(w as f64), Object::Real(h as f64)]);
                d.set("Resources", Dictionary::new());
                let rot = normalize_rotation(*rotation as i64);
                if rot != 0 {
                    d.set("Rotate", rot);
                }
                d
            }
            _ => unreachable!("spec/origin mismatch"),
        };
        out.objects.insert(new_id, Object::Dictionary(page_obj));
        append_page_annotations(&mut out, new_id, spec.annotations(), &mut annot_fonts, signatures);
        progress(i as u32 + 1, total);
    }

    let mut pages_dict = Dictionary::new();
    pages_dict.set("Type", "Pages");
    pages_dict.set("Count", kids.len() as i64);
    pages_dict.set("Kids", kids.into_iter().map(Object::Reference).collect::<Vec<_>>());
    out.objects.insert(pages_id, Object::Dictionary(pages_dict));

    let mut catalog = Dictionary::new();
    catalog.set("Type", "Catalog");
    catalog.set("Pages", pages_id);
    let catalog_id = out.add_object(catalog);

    let mut info = Dictionary::new();
    info.set("Producer", Object::string_literal("Mosh PDF Tools"));
    let info_id = out.add_object(info);

    out.trailer.set("Root", catalog_id);
    out.trailer.set("Info", info_id);
    Ok(out)
}

fn parallel_compress_streams(doc: &mut Document) {
    let ids: Vec<ObjectId> = doc
        .objects
        .iter()
        .filter_map(|(id, obj)| match obj {
            Object::Stream(s) if s.allows_compression && !s.is_compressed() && s.content.len() > 64 => {
                Some(*id)
            }
            _ => None,
        })
        .collect();

    let compressed: Vec<(ObjectId, Vec<u8>)> = ids
        .par_iter()
        .filter_map(|id| {
            let Some(Object::Stream(s)) = doc.objects.get(id) else { return None };
            let mut copy = s.clone();
            copy.compress().ok()?;
            copy.is_compressed().then_some((*id, copy.content))
        })
        .collect();

    for (id, data) in compressed {
        if let Some(Object::Stream(s)) = doc.objects.get_mut(&id) {
            s.dict.set("Filter", "FlateDecode");
            s.set_content(data);
        }
    }
}

fn save_options() -> lopdf::SaveOptions {
    lopdf::SaveOptions::builder()
        .use_object_streams(true)
        .use_xref_streams(true)
        .max_objects_per_stream(200)
        .compression_level(9)
        .build()
}

/// Compresses uncompressed streams in parallel and serialises `doc` with object
/// streams and a cross-reference stream (PDF 1.5+).
pub fn serialize(doc: &mut Document) -> Result<Vec<u8>, String> {
    parallel_compress_streams(doc);
    let mut buf = Vec::new();
    doc.save_with_options(&mut buf, save_options())
        .map_err(|e| format!("Failed to write PDF: {e}"))?;
    Ok(buf)
}

/// Measures the serialized byte size of `doc` without allocating an output buffer.
pub fn serialized_size(doc: &mut Document) -> Result<u64, String> {
    struct CountingWriter(u64);
    impl Write for CountingWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0 += buf.len() as u64;
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let mut counter = CountingWriter(0);
    doc.save_with_options(&mut counter, save_options())
        .map_err(|e| format!("Failed to measure PDF: {e}"))?;
    Ok(counter.0)
}

/// Loads a PDF from disk, refusing documents that need a password.
pub fn load_document(path: &str) -> Result<Document, String> {
    let doc = Document::load(path).map_err(|e| format!("Could not open PDF: {e}"))?;
    if doc.trailer.has(b"Encrypt") && doc.encryption_state.is_none() {
        return Err("This PDF is password-protected and cannot be edited.".into());
    }
    if doc.get_pages().is_empty() {
        return Err("This PDF has no pages (or its page tree is damaged).".into());
    }
    Ok(doc)
}

/// Builds a [`PageSpec`] list covering every page of `source`.
pub fn all_pages(source: &str, count: usize) -> Vec<PageSpec> {
    (0..count as u32)
        .map(|index| PageSpec::Pdf { source: source.to_string(), index, rotation: 0, annotations: vec![] })
        .collect()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use lopdf::content::{Content, Operation};
    use lopdf::dictionary;

    /// Creates a simple test PDF with `n` text pages (with one inherited
    /// MediaBox/Resources to exercise attribute flattening).
    pub fn sample_doc(n: usize, label: &str) -> Document {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(lopdf::dictionary! {
            "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica",
        });
        let resources_id = doc.add_object(lopdf::dictionary! {
            "Font" => lopdf::dictionary! { "F1" => font_id },
        });
        let mut kids = vec![];
        for i in 0..n {
            let content = Content {
                operations: vec![
                    Operation::new("BT", vec![]),
                    Operation::new("Tf", vec!["F1".into(), 36.into()]),
                    Operation::new("Td", vec![72.into(), 700.into()]),
                    Operation::new("Tj", vec![Object::string_literal(format!("{label} page {}", i + 1))]),
                    Operation::new("ET", vec![]),
                ],
            };
            let content_id = doc.add_object(Stream::new(Dictionary::new(), content.encode().unwrap()));
            let page_id = doc.add_object(lopdf::dictionary! {
                "Type" => "Page", "Parent" => pages_id, "Contents" => content_id,
            });
            kids.push(page_id.into());
        }
        doc.objects.insert(
            pages_id,
            Object::Dictionary(lopdf::dictionary! {
                "Type" => "Pages", "Kids" => kids, "Count" => n as i64,
                "Resources" => resources_id,
                "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            }),
        );
        let catalog_id = doc.add_object(lopdf::dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", catalog_id);
        doc
    }

    fn roundtrip(mut doc: Document) -> Document {
        let bytes = serialize(&mut doc).unwrap();
        Document::load_mem(&bytes).unwrap()
    }

    #[test]
    fn compose_reorders_deletes_inserts_and_rotates() {
        let a = sample_doc(5, "A");
        let b = sample_doc(3, "B");
        let mut sources = HashMap::new();
        sources.insert("a".to_string(), &a);
        sources.insert("b".to_string(), &b);
        let pages = vec![
            PageSpec::Pdf { source: "a".into(), index: 4, rotation: 0, annotations: vec![] },
            PageSpec::Blank { width: 300.0, height: 400.0, rotation: 0, annotations: vec![] },
            PageSpec::Pdf { source: "b".into(), index: 1, rotation: 90, annotations: vec![] },
            PageSpec::Pdf { source: "a".into(), index: 0, rotation: -90, annotations: vec![] },
            PageSpec::Pdf { source: "a".into(), index: 0, rotation: 0, annotations: vec![] },
        ];
        let out = roundtrip(compose(&sources, &pages, &|_, _| {}).unwrap());
        let ids: Vec<_> = out.get_pages().into_values().collect();
        assert_eq!(ids.len(), 5);
        let p0 = out.get_dictionary(ids[0]).unwrap();
        assert!(p0.has(b"MediaBox"), "inherited MediaBox flattened");
        assert!(p0.has(b"Resources"), "inherited Resources flattened");
        let p2 = out.get_dictionary(ids[2]).unwrap();
        assert_eq!(p2.get(b"Rotate").unwrap().as_i64().unwrap(), 90);
        let p3 = out.get_dictionary(ids[3]).unwrap();
        assert_eq!(p3.get(b"Rotate").unwrap().as_i64().unwrap(), 270);
        let text = out.extract_text(&[1]).unwrap();
        assert!(text.contains("A page 5"), "got {text:?}");
        let text = out.extract_text(&[3]).unwrap();
        assert!(text.contains("B page 2"), "got {text:?}");
    }

    #[test]
    fn compose_rejects_empty_and_bad_index() {
        let a = sample_doc(2, "A");
        let mut sources = HashMap::new();
        sources.insert("a".to_string(), &a);
        assert!(compose(&sources, &[], &|_, _| {}).is_err());
        let bad = vec![PageSpec::Pdf { source: "a".into(), index: 9, rotation: 0, annotations: vec![] }];
        assert!(compose(&sources, &bad, &|_, _| {}).is_err());
    }
}
