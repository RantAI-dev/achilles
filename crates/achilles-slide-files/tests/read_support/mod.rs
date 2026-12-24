//! Packages built by the tests, and the deck an update reads as. No file of a real program is in
//! the repository.
#![allow(dead_code, reason = "shared: each test binary uses a subset")]

use achilles_office::ooxml::package_write::PackageWriter;
use achilles_slide_codec::deck::{Deck, Element, Slide};
use achilles_slide_files::{ReadPptx, read_pptx};
use yrs::updates::decoder::Decode;
use yrs::{Doc, Transact, Update};

const NAMESPACES: &str = concat!(
    r#"xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" "#,
    r#"xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" "#,
    r#"xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main""#,
);

pub fn part(tag: &str, attributes: &str, body: &str) -> Vec<u8> {
    format!("<p:{tag} {NAMESPACES} {attributes}>{body}</p:{tag}>").into_bytes()
}

pub fn tree(shapes: &str) -> String {
    format!("<p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/>{shapes}</p:spTree></p:cSld>")
}

pub fn xfrm([x, y, w, h]: [i64; 4]) -> String {
    format!(r#"<a:xfrm><a:off x="{x}" y="{y}"/><a:ext cx="{w}" cy="{h}"/></a:xfrm>"#)
}

/// A `p:sp`. `nv` stands in `p:nvPr`, `properties` in `p:spPr`.
pub fn shape(nv: &str, properties: &str, rest: &str) -> String {
    sp("", nv, properties, rest)
}

/// A `p:sp` that is a text box.
pub fn boxed(properties: &str, rest: &str) -> String {
    sp(r#"txBox="1""#, "", properties, rest)
}

fn sp(of: &str, nv: &str, properties: &str, rest: &str) -> String {
    format!(
        r#"<p:sp><p:nvSpPr><p:cNvPr id="2" name="s"/><p:cNvSpPr {of}/><p:nvPr>{nv}</p:nvPr></p:nvSpPr><p:spPr>{properties}</p:spPr>{rest}</p:sp>"#
    )
}

pub fn words(paragraphs: &str) -> String {
    format!("<p:txBody><a:bodyPr/>{paragraphs}</p:txBody>")
}

pub fn run(properties: &str, text: &str) -> String {
    format!("<a:r><a:rPr {properties}/><a:t>{text}</a:t></a:r>")
}

/// A text box of one paragraph per line, at a place of its own.
pub fn text_box(lines: &[&str]) -> String {
    let paragraphs: String = lines
        .iter()
        .map(|line| format!("<a:p>{}</a:p>", run("", line)))
        .collect();
    boxed(&xfrm([0, 0, 100, 100]), &words(&paragraphs))
}

pub fn picture(relationship: &str) -> String {
    format!(
        r#"<p:pic><p:nvPicPr><p:cNvPr id="3" name="p" descr="a picture"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="{relationship}"/></p:blipFill><p:spPr>{}</p:spPr></p:pic>"#,
        xfrm([0, 0, 100, 100])
    )
}

/// The first 24 bytes of a PNG, which is all its sides are read from.
pub fn png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
    bytes.extend(width.to_be_bytes());
    bytes.extend(height.to_be_bytes());
    bytes
}

/// One relationship of a slide beside its layout. Their ids are `rId2` and up, in order.
pub enum Rel<'a> {
    Part(&'a str, &'a str),
    External(&'a str, &'a str),
}

const MASTER: &str = "ppt/slideMasters/slideMaster1.xml";
const LAYOUT: &str = "ppt/slideLayouts/slideLayout1.xml";
const THEME: &str = "ppt/theme/theme1.xml";
const PRESENTATION: &str = "ppt/presentation.xml";

/// A package with one master, one layout and the slides added to it.
pub struct Pptx {
    pub writer: PackageWriter,
    /// The shapes of the master and of the layout.
    pub master: String,
    pub layout: String,
    /// Entries of the master's layout list and of the slide list, after the usual ones.
    pub layout_ids: String,
    pub slide_ids: String,
    /// What stands in `p:cSld` of the slides added from here on, before their shapes.
    pub background: String,
    /// What stands in the theme's `a:fmtScheme`.
    pub formats: String,
    /// Whether the first master lists no layout.
    pub bare_master: bool,
    /// The entries of the master list after the first.
    master_ids: Vec<String>,
    /// Leaves `p:sldIdLst` out, as a presentation without slides may.
    pub unlisted: bool,
    /// What stands in the master's `p:txStyles`, and in `p:defaultTextStyle`.
    pub styles: String,
    pub defaults: String,
    slides: Vec<String>,
}

impl Default for Pptx {
    fn default() -> Self {
        let mut writer = PackageWriter::new();
        writer
            .relate(None, &kind("officeDocument"), PRESENTATION)
            .unwrap();
        writer
            .relate(Some(PRESENTATION), &kind("slideMaster"), MASTER)
            .unwrap();
        writer
            .relate(Some(MASTER), &kind("slideLayout"), LAYOUT)
            .unwrap();
        writer.relate(Some(MASTER), &kind("theme"), THEME).unwrap();
        writer
            .relate(Some(LAYOUT), &kind("slideMaster"), MASTER)
            .unwrap();
        Self {
            writer,
            master: String::new(),
            layout: String::new(),
            layout_ids: String::new(),
            slide_ids: String::new(),
            background: String::new(),
            formats: String::new(),
            bare_master: false,
            master_ids: Vec::new(),
            unlisted: false,
            styles: String::new(),
            defaults: String::new(),
            slides: Vec::new(),
        }
    }
}

pub fn kind(name: &str) -> String {
    achilles_office::ooxml::relationship::kind(name)
}

impl Pptx {
    pub fn add(&mut self, name: &str, data: Vec<u8>) {
        self.writer.add_part(name, "application/xml", data).unwrap();
    }

    /// The name of the next slide part.
    pub fn next_slide(&self) -> String {
        format!("ppt/slides/slide{}.xml", self.slides.len() + 1)
    }

    pub fn slide_with(&mut self, attributes: &str, shapes: &str, rest: &str, rels: &[Rel<'_>]) {
        let name = self.next_slide();
        let id = self
            .writer
            .relate(Some(PRESENTATION), &kind("slide"), &name)
            .unwrap();
        self.writer
            .relate(Some(&name), &kind("slideLayout"), LAYOUT)
            .unwrap();
        for rel in rels {
            match rel {
                Rel::Part(of, target) => self.writer.relate(Some(&name), &kind(of), target),
                Rel::External(of, to) => self.writer.relate_external(Some(&name), &kind(of), to),
            }
            .unwrap();
        }
        let tree = tree(shapes).replace("<p:cSld>", &format!("<p:cSld>{}", self.background));
        let body = format!("{tree}{rest}");
        self.add(&name, part("sld", attributes, &body));
        self.slides.push(id);
    }

    pub fn slide(&mut self, shapes: &str) {
        self.slide_with("", shapes, "", &[]);
    }

    /// One more master, with a theme of its own and this many empty layouts.
    pub fn add_master(&mut self, layouts: usize, formats: &str) {
        let at = self.master_ids.len() + 2;
        let master = format!("ppt/slideMasters/slideMaster{at}.xml");
        let own = format!("ppt/theme/theme{at}.xml");
        let writer = &mut self.writer;
        let id = writer
            .relate(Some(PRESENTATION), &kind("slideMaster"), &master)
            .unwrap();
        self.master_ids.push(id);
        writer.relate(Some(&master), &kind("theme"), &own).unwrap();
        self.add(&own, theme(formats));
        let mut list = String::new();
        for n in 0..layouts {
            let layout = format!("ppt/slideLayouts/slideLayout{at}_{n}.xml");
            let id = self
                .writer
                .relate(Some(&master), &kind("slideLayout"), &layout)
                .unwrap();
            list += &format!(r#"<p:sldLayoutId r:id="{id}"/>"#);
            self.add(&layout, part("sldLayout", "", &tree("")));
        }
        let body = format!("{}<p:sldLayoutIdLst>{list}</p:sldLayoutIdLst>", tree(""));
        self.add(&master, part("sldMaster", "", &body));
    }

    pub fn build(mut self) -> Vec<u8> {
        let slides: String = self
            .slides
            .iter()
            .enumerate()
            .map(|(at, id)| format!(r#"<p:sldId id="{}" r:id="{id}"/>"#, 256 + at))
            .chain([self.slide_ids.clone()])
            .collect();
        let masters: String = ["rId1".to_owned()]
            .iter()
            .chain(&self.master_ids)
            .map(|id| format!(r#"<p:sldMasterId r:id="{id}"/>"#))
            .collect();
        let slides = match self.unlisted {
            true => String::new(),
            false => format!("<p:sldIdLst>{slides}</p:sldIdLst>"),
        };
        let presentation = format!(
            r#"<p:sldMasterIdLst>{masters}</p:sldMasterIdLst>{slides}<p:sldSz cx="12192000" cy="6858000"/><p:defaultTextStyle>{}</p:defaultTextStyle>"#,
            self.defaults
        );
        self.add(PRESENTATION, part("presentation", "", &presentation));
        let first = if self.bare_master {
            ""
        } else {
            r#"<p:sldLayoutId r:id="rId1"/>"#
        };
        let master = format!(
            r#"{}<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst>{first}{}</p:sldLayoutIdLst><p:txStyles>{}</p:txStyles>"#,
            tree(&self.master),
            self.layout_ids,
            self.styles
        );
        self.add(MASTER, part("sldMaster", "", &master));
        let layout = tree(&self.layout);
        self.add(LAYOUT, part("sldLayout", "", &layout));
        self.add(THEME, theme(&self.formats));
        self.writer.write(1 << 28).unwrap()
    }
}

/// A theme part whose `a:fmtScheme` holds `formats`.
pub fn theme(formats: &str) -> Vec<u8> {
    let colors: String = [
        "dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5",
        "accent6", "hlink", "folHlink",
    ]
    .iter()
    .enumerate()
    .map(|(at, name)| format!(r#"<a:{name}><a:srgbClr val="{at:06X}"/></a:{name}>"#))
    .collect();
    format!(
        r#"<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="c">{colors}</a:clrScheme><a:fontScheme name="f"><a:majorFont><a:latin typeface="Georgia"/></a:majorFont><a:minorFont><a:latin typeface="Verdana"/></a:minorFont></a:fontScheme><a:fmtScheme name="s">{formats}</a:fmtScheme></a:themeElements></a:theme>"#
    )
    .into_bytes()
}

/// A package of one slide with these shapes.
pub fn one_slide(shapes: &str) -> Vec<u8> {
    let mut pptx = Pptx::default();
    pptx.slide(shapes);
    pptx.build()
}

pub fn document(update: &[u8]) -> Doc {
    let doc = achilles_crdt::new_document();
    doc.transact_mut()
        .apply_update(Update::decode_v1(update).unwrap())
        .unwrap();
    doc
}

/// The deck an update reads as, in which nothing broke a rule.
pub fn deck(update: &[u8]) -> Deck {
    let deck = achilles_slides::stored_deck(&document(update));
    assert_eq!(deck.skipped, 0, "a stored value broke a rule");
    deck
}

pub fn read(source: &[u8]) -> (ReadPptx, Deck) {
    let read = read_pptx(source).unwrap();
    let deck = deck(&read.update);
    (read, deck)
}

pub fn slide(deck: &Deck, at: usize) -> &Slide {
    deck.slides.get(at).unwrap()
}

pub fn element(slide: &Slide, at: usize) -> &Element {
    slide.page.elements.get(at).unwrap()
}

/// The dropped list as pairs.
pub fn dropped(read: &ReadPptx) -> Vec<(&str, u64)> {
    let entries = read.dropped.iter();
    entries.map(|d| (d.feature.as_str(), d.count)).collect()
}
