//! XLSX packages built by hand, for the tests of this crate and of the server.
#![allow(dead_code, reason = "shared: each test binary uses a subset")]

use std::io::{Cursor, Write};

use zip::write::SimpleFileOptions;

const MAIN: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
pub const RELS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE_RELS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const OOXML: &str = "application/vnd.openxmlformats-officedocument";

pub const TYPES: &str = "[Content_Types].xml";
pub const ROOT_RELS: &str = "_rels/.rels";
pub const WORKBOOK: &str = "xl/workbook.xml";
pub const WORKBOOK_RELS: &str = "xl/_rels/workbook.xml.rels";
pub const SHEET: &str = "xl/worksheets/sheet1.xml";
pub const WORKBOOK_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";

/// Cell formats: 0 plain, 1 the built-in date 14, 2 `<b val="0"/>`, 3 bold, 4 a dashed border.
const STYLES: &str = concat!(
    r#"<fonts><font><sz val="11"/><name val="Calibri"/></font>"#,
    r#"<font><b val="0"/><sz val="11"/><name val="Calibri"/></font>"#,
    r#"<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>"#,
    r#"<fills><fill/></fills>"#,
    r#"<borders><border/><border><left style="dashed"/></border></borders>"#,
    r#"<cellStyleXfs><xf/></cellStyleXfs>"#,
    r#"<cellXfs><xf/><xf numFmtId="14"/><xf fontId="1"/><xf fontId="2"/><xf borderId="1"/></cellXfs>"#,
    r#"<cellStyles><cellStyle name="Normal" xfId="0"/></cellStyles>"#,
);

pub struct Package(pub Vec<(String, String)>);

impl Package {
    /// A workbook of these sheets, each given by the children of its `<worksheet>`.
    pub fn new(sheets: &[(&str, &str)]) -> Self {
        let mut listed = String::new();
        let mut relations = String::new();
        let mut parts = vec![
            (
                TYPES.to_owned(),
                content_types("/xl/workbook.xml", WORKBOOK_TYPE),
            ),
            (ROOT_RELS.to_owned(), main_part(WORKBOOK)),
        ];
        for (i, (name, body)) in sheets.iter().enumerate() {
            let n = i + 1;
            listed += &format!(r#"<sheet name="{name}" sheetId="{n}" r:id="rId{n}"/>"#);
            relations += &relation(
                &format!("rId{n}"),
                "worksheet",
                &format!("worksheets/sheet{n}.xml"),
            );
            parts.push((format!("xl/worksheets/sheet{n}.xml"), worksheet(body)));
        }
        relations += &relation("rIdS", "styles", "styles.xml");
        parts.push((WORKBOOK.to_owned(), workbook(&listed)));
        parts.push((WORKBOOK_RELS.to_owned(), relationships(&relations)));
        parts.push((
            "xl/styles.xml".to_owned(),
            format!(r#"<styleSheet xmlns="{MAIN}">{STYLES}</styleSheet>"#),
        ));
        Self(parts)
    }

    /// One sheet holding these rows.
    pub fn rows(rows: &str) -> Self {
        Self::new(&[("Sheet1", &format!("<sheetData>{rows}</sheetData>"))])
    }

    pub fn set(mut self, name: &str, content: impl Into<String>) -> Self {
        self.0.retain(|(part, _)| part != name);
        self.0.push((name.to_owned(), content.into()));
        self
    }

    pub fn replace(mut self, name: &str, from: &str, to: &str) -> Self {
        let part = self.0.iter_mut().find(|(part, _)| part == name);
        let (_, content) = part.unwrap_or_else(|| panic!("no part {name}"));
        assert!(content.contains(from), "{from} is not in {name}");
        *content = content.replace(from, to);
        self
    }

    pub fn names(self, names: &str) -> Self {
        let to = format!("</sheets><definedNames>{names}</definedNames>");
        self.replace(WORKBOOK, "</sheets>", &to)
    }

    /// Declares the content type of the part `name`.
    pub fn typed(self, name: &str, content_type: &str) -> Self {
        let added =
            format!(r#"<Override PartName="/{name}" ContentType="{content_type}"/></Types>"#);
        self.replace(TYPES, "</Types>", &added)
    }

    /// Relates the workbook to one more target.
    pub fn related(self, id: &str, kind: &str, target: &str) -> Self {
        let added = format!("{}</Relationships>", relation(id, kind, target));
        self.replace(WORKBOOK_RELS, "</Relationships>", &added)
    }

    /// The shared strings, each the children of one `<si>`.
    pub fn strings(self, strings: &[&str]) -> Self {
        let items: String = strings
            .iter()
            .map(|one| format!("<si>{one}</si>"))
            .collect();
        self.related("rIdT", "sharedStrings", "sharedStrings.xml")
            .set(
                "xl/sharedStrings.xml",
                format!(r#"<sst xmlns="{MAIN}">{items}</sst>"#),
            )
    }

    pub fn zip(&self) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, content) in &self.0 {
            zip.start_file(name.as_str(), SimpleFileOptions::default())
                .unwrap();
            zip.write_all(content.as_bytes()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }
}

pub fn content_types(main: &str, main_type: &str) -> String {
    format!(
        concat!(
            r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">"#,
            r#"<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>"#,
            r#"<Default Extension="xml" ContentType="application/xml"/>"#,
            r#"<Default Extension="png" ContentType="image/png"/>"#,
            r#"<Override PartName="{}" ContentType="{}"/></Types>"#,
        ),
        main, main_type
    )
}

/// The relationships of a package whose main part is `target`.
pub fn main_part(target: &str) -> String {
    relationships(&relation("rId1", "officeDocument", target))
}

/// The content type of a part of a spreadsheet, such as `table`.
pub fn spreadsheet_type(part: &str) -> String {
    format!("{OOXML}.spreadsheetml.{part}+xml")
}

pub fn workbook(sheets: &str) -> String {
    format!(r#"<workbook xmlns="{MAIN}" xmlns:r="{RELS}"><sheets>{sheets}</sheets></workbook>"#)
}

pub fn worksheet(body: &str) -> String {
    format!(r#"<worksheet xmlns="{MAIN}" xmlns:r="{RELS}">{body}</worksheet>"#)
}

pub fn relation(id: &str, kind: &str, target: &str) -> String {
    format!(r#"<Relationship Id="{id}" Type="{RELS}/{kind}" Target="{target}"/>"#)
}

pub fn relationships(of: &str) -> String {
    format!(r#"<Relationships xmlns="{PACKAGE_RELS}">{of}</Relationships>"#)
}

/// A cell holding an inline string.
pub fn inline(at: &str, value: &str) -> String {
    format!(r#"<c r="{at}" t="inlineStr"><is><t>{value}</t></is></c>"#)
}
