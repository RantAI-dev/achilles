//! Word files written by hand and zipped here, and short forms of the trees they read into.

use std::io::{Cursor, Write};

use achilles_office::Dropped;
use achilles_office::docx::{Imported, read_docx};
use serde_json::{Value, json};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use super::*;

pub(super) const KINDS: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NAMESPACES: &str = "xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\" \
     xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" \
     xmlns:wp=\"http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing\" \
     xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" \
     xmlns:pic=\"http://schemas.openxmlformats.org/drawingml/2006/picture\" \
     xmlns:mc=\"http://schemas.openxmlformats.org/markup-compatibility/2006\" \
     xmlns:m=\"http://schemas.openxmlformats.org/officeDocument/2006/math\" \
     xmlns:v=\"urn:schemas-microsoft-com:vml\" \
     xmlns:o=\"urn:schemas-microsoft-com:office:office\" \
     xmlns:w14=\"http://schemas.microsoft.com/office/word/2010/wordml\" \
     xmlns:wps=\"http://schemas.microsoft.com/office/word/2010/wordprocessingShape\" \
     xmlns:odd=\"http://example.com/odd\"";

/// One part of a fixture with its root element and the namespaces.
pub(super) fn root(name: &str, content: &str) -> String {
    format!("<w:{name} {NAMESPACES}>{content}</w:{name}>")
}

/// A `.docx` in the making.
#[derive(Default)]
pub(super) struct Word {
    body: String,
    styles: Option<String>,
    numbering: Option<String>,
    /// Id, kind, target and whether it is outside the package.
    links: Vec<(String, String, String, bool)>,
    parts: Vec<(String, Vec<u8>)>,
}

impl Word {
    pub(super) fn new(body: &str) -> Self {
        Self {
            body: body.to_owned(),
            ..Self::default()
        }
    }

    pub(super) fn styles(mut self, styles: &str) -> Self {
        self.styles = Some(root("styles", styles));
        self
    }

    pub(super) fn numbering(mut self, numbering: &str) -> Self {
        self.numbering = Some(root("numbering", numbering));
        self
    }

    /// A relationship of the document to an address outside the package.
    pub(super) fn outside(mut self, id: &str, address: &str) -> Self {
        let link = (id.into(), "hyperlink".into(), address.into(), true);
        self.links.push(link);
        self
    }

    /// A part beside the document, which links to it.
    pub(super) fn part(mut self, id: &str, kind: &str, name: &str, data: &[u8]) -> Self {
        let link = (id.into(), kind.into(), name.into(), false);
        self.links.push(link);
        self.parts.push((format!("word/{name}"), data.to_vec()));
        self
    }

    /// A link of the document to a part that the package does not hold.
    pub(super) fn dangling(mut self, kind: &str, target: &str) -> Self {
        let link = ("dangling".into(), kind.into(), target.into(), false);
        self.links.push(link);
        self
    }

    pub(super) fn bytes(&self) -> Vec<u8> {
        let document = root("document", &format!("<w:body>{}</w:body>", self.body));
        self.with_document(document.as_bytes())
    }

    /// The package with these bytes as its document part.
    pub(super) fn with_document(&self, document: &[u8]) -> Vec<u8> {
        let mut links = self.links.clone();
        let mut parts = self.parts.clone();
        for (content, kind) in [(&self.styles, "styles"), (&self.numbering, "numbering")] {
            if let Some(content) = content {
                let name = format!("{kind}.xml");
                links.push((format!("id-{kind}"), kind.into(), name.clone(), false));
                parts.push((format!("word/{name}"), content.clone().into_bytes()));
            }
        }
        let relationships: String = links
            .iter()
            .map(|(id, kind, target, external)| {
                let mode = if *external {
                    " TargetMode=\"External\""
                } else {
                    ""
                };
                format!(
                    "<Relationship Id=\"{id}\" Type=\"{KINDS}/{kind}\" Target=\"{target}\"{mode}/>"
                )
            })
            .collect();
        parts.push(("word/document.xml".into(), document.to_vec()));
        parts.push((
            "word/_rels/document.xml.rels".into(),
            relationships_part(&relationships),
        ));
        package(parts)
    }
}

fn relationships_part(relationships: &str) -> Vec<u8> {
    format!(
        "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
         {relationships}</Relationships>"
    )
    .into_bytes()
}

/// A package of these parts, with its content types and its link to the document. Nothing is
/// compressed, so that a big fixture is not refused for how well it deflates.
pub(super) fn package(parts: Vec<(String, Vec<u8>)>) -> Vec<u8> {
    package_as(parts, CompressionMethod::Stored)
}

pub(super) fn package_as(mut parts: Vec<(String, Vec<u8>)>, method: CompressionMethod) -> Vec<u8> {
    let types = "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
        <Default Extension=\"xml\" ContentType=\"application/xml\"/></Types>";
    parts.push(("[Content_Types].xml".into(), types.into()));
    let main = format!(
        "<Relationship Id=\"rId1\" Type=\"{KINDS}/officeDocument\" Target=\"word/document.xml\"/>"
    );
    parts.push(("_rels/.rels".into(), relationships_part(&main)));
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(method);
    for (name, data) in parts {
        zip.start_file(name, options).unwrap();
        zip.write_all(&data).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

/// Reads a file whose tree the schema accepts.
pub(super) fn read(word: &Word) -> Imported {
    let imported = read_docx(&word.bytes()).unwrap();
    assert_eq!(validate_doc(&imported.doc), Ok(()));
    imported
}

/// The blocks of a tree without the attributes that are null or the same on every link.
pub(super) fn slim(doc: &PmNode) -> Value {
    fn trim(value: &mut Value) {
        match value {
            Value::Array(items) => items.iter_mut().for_each(trim),
            Value::Object(map) => {
                if let Some(Value::Object(attrs)) = map.get_mut("attrs") {
                    attrs.retain(|key, value| {
                        !value.is_null() && !matches!(key.as_str(), "target" | "rel")
                    });
                    if attrs.is_empty() {
                        map.remove("attrs");
                    }
                }
                map.values_mut().for_each(trim);
            }
            _ => {}
        }
    }
    let mut value = serde_json::to_value(doc).unwrap();
    trim(&mut value);
    value
        .get_mut("content")
        .map(Value::take)
        .unwrap_or_default()
}

/// The blocks a body reads into, when nothing is left out of it.
pub(super) fn whole(word: &Word) -> Value {
    let imported = read(word);
    assert_eq!(imported.dropped, []);
    slim(&imported.doc)
}

pub(super) fn left_out(features: &[(&str, u64)]) -> Vec<Dropped> {
    features
        .iter()
        .map(|(feature, count)| Dropped::new(feature, *count))
        .collect()
}

/// A run of text, with these run properties.
pub(super) fn run(properties: &str, content: &str) -> String {
    format!("<w:r><w:rPr>{properties}</w:rPr><w:t xml:space=\"preserve\">{content}</w:t></w:r>")
}

/// A paragraph with these paragraph properties and this content.
pub(super) fn wp(properties: &str, content: &str) -> String {
    format!("<w:p><w:pPr>{properties}</w:pPr>{content}</w:p>")
}

/// A plain paragraph of text.
pub(super) fn line(content: &str) -> String {
    wp("", &run("", content))
}

/// A paragraph of the style.
pub(super) fn styled(style: &str, content: &str) -> String {
    wp(&format!("<w:pStyle w:val=\"{style}\"/>"), &run("", content))
}

/// A paragraph of the list `num` at `level`.
pub(super) fn item(num: u32, level: u32, content: &str) -> String {
    let numbering =
        format!("<w:numPr><w:ilvl w:val=\"{level}\"/><w:numId w:val=\"{num}\"/></w:numPr>");
    wp(&numbering, &run("", content))
}

/// An abstract list whose levels 0 to 8 have this format and label.
pub(super) fn levels(id: u32, format: &str, label: &str, rest: &str) -> String {
    let levels: String = (0..9)
        .map(|level| {
            let left = 720 * (level + 1);
            format!(
                "<w:lvl w:ilvl=\"{level}\"><w:start w:val=\"1\"/><w:numFmt w:val=\"{format}\"/>\
                 <w:lvlText w:val=\"{label}\"/>{rest}<w:pPr><w:ind w:left=\"{left}\"/></w:pPr></w:lvl>"
            )
        })
        .collect();
    format!("<w:abstractNum w:abstractNumId=\"{id}\">{levels}</w:abstractNum>")
}

/// The instance `num` of the abstract list `list`.
pub(super) fn instance(num: u32, list: u32, rest: &str) -> String {
    format!("<w:num w:numId=\"{num}\"><w:abstractNumId w:val=\"{list}\"/>{rest}</w:num>")
}

pub(super) fn jp(content: &str) -> Value {
    json!({ "type": "paragraph", "content": [text(content)] })
}

pub(super) fn jitem(blocks: Value) -> Value {
    node("listItem", blocks)
}
