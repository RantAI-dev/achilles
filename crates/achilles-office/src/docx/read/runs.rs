//! The inline content of one paragraph: runs, links, fields and the marks each run shows.

use std::rc::Rc;

use achilles_doc_codec::{PmMark, PmNode, validate_url};
use serde_json::Value;

use crate::docx::read::Reader;
use crate::docx::read::fields::{Effect, effect_of};
use crate::docx::read::styles::{CharRole, Role, RunLook, Style, toggle};
use crate::docx::read::xml::{Space, Xml};
use crate::error::OfficeError;
use crate::ooxml::address::cleaned;

/// The most bytes of a link title.
const MAX_TITLE_BYTES: usize = 1_024;

/// A link the document may keep.
#[derive(Debug)]
pub(super) struct Link {
    href: String,
    title: Option<String>,
}

/// A piece of a paragraph. A paragraph with more text than one block holds has several.
pub(super) enum Segment {
    Text(Vec<PmNode>),
}

/// What is read out of one paragraph.
#[derive(Default)]
pub(super) struct Content {
    pub segments: Vec<Segment>,
    /// The text of the block being filled, and its bytes.
    open: Vec<PmNode>,
    bytes: usize,
    /// Whether the paragraph starts with a checkbox, and whether it is ticked.
    pub task: Option<bool>,
    /// Text of a code block: no marks, and breaks are newlines.
    code: bool,
    /// What the paragraph style says about runs, unless the style is the block itself.
    style: RunLook,
    /// Hidden by the paragraph style, whatever that style is.
    hidden: Option<bool>,
}

impl Content {
    pub(super) fn new(style: &Style) -> Self {
        Self {
            code: style.role == Role::Code,
            style: match style.role {
                Role::Text => style.run,
                _ => RunLook::default(),
            },
            hidden: style.run.hidden,
            ..Self::default()
        }
    }

    pub(super) fn has_text(&self) -> bool {
        !self.open.is_empty() || !self.segments.is_empty()
    }

    /// Starts the paragraph with the text another one left.
    pub(super) fn carry(&mut self, nodes: Vec<PmNode>) {
        let text = nodes.iter().filter_map(|node| node.text.as_deref());
        self.bytes = text.map(str::len).sum();
        self.open = nodes;
    }

    /// All the text of the paragraph, for the one it joins.
    pub(super) fn take_text(&mut self) -> Vec<PmNode> {
        let segments = std::mem::take(&mut self.segments);
        segments
            .into_iter()
            .flat_map(|Segment::Text(nodes)| nodes)
            .collect()
    }

    /// Ends the text block being filled.
    pub(super) fn cut(&mut self) {
        if !self.open.is_empty() {
            self.segments
                .push(Segment::Text(std::mem::take(&mut self.open)));
        }
        self.bytes = 0;
    }
}

/// A run's `w:t` as Word shows it.
fn text_of(element: &Xml) -> String {
    let text = if element.preserves_space() {
        element.text.as_str()
    } else {
        element.text.trim_matches([' ', '\t', '\r', '\n'])
    };
    text.replace(['\r', '\n'], " ")
}

/// The most of `text` that fits in `room` bytes, cut between two characters.
fn fitting(text: &str, room: usize) -> usize {
    if text.len() <= room {
        return text.len();
    }
    let mut end = room;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    end
}

fn mark(kind: &str) -> PmMark {
    PmMark {
        kind: kind.to_owned(),
        attrs: Default::default(),
    }
}

fn link_mark(link: &Link) -> PmMark {
    let mut mark = mark("link");
    mark.attrs
        .insert("href".to_owned(), Value::from(link.href.as_str()));
    if let Some(title) = &link.title {
        mark.attrs
            .insert("title".to_owned(), Value::from(title.as_str()));
    }
    mark
}

impl Reader {
    /// Reads the children of a paragraph, or of an element that wraps some of them.
    pub(super) fn inline(
        &mut self,
        content: &mut Content,
        parent: &Xml,
        link: Option<&Rc<Link>>,
    ) -> Result<(), OfficeError> {
        for element in &parent.kids {
            match (element.space, &*element.name) {
                (Space::Word, "r") => self.run(content, element, link)?,
                (Space::Word, "pPr" | "rPr" | "sdtPr" | "sdtEndPr" | "fldData") => {}
                (Space::Word, "hyperlink") => {
                    let inner = self.hyperlink(element);
                    self.inline(content, element, inner.as_ref().or(link))?;
                }
                (Space::Word, "fldSimple") => {
                    let effect = effect_of(element.attr("instr").unwrap_or_default());
                    if effect == Effect::Contents {
                        self.dropped.add("tableOfContents");
                        continue;
                    }
                    let inner = self.field_link(effect);
                    self.inline(content, element, inner.as_ref().or(link))?;
                }
                (Space::Word, "del" | "moveFrom") => self.dropped.add("trackedChanges"),
                (Space::Word, "ins" | "moveTo") => {
                    self.dropped.add("trackedChanges");
                    self.inline(content, element, link)?;
                }
                (Space::Word, "sdt") => self.control(content, element, link)?,
                (Space::Math, "oMath") => self.equation(content, element, link)?,
                // Any other element of Word or of math only wraps what it holds.
                (Space::Word | Space::Math, _) => self.inline(content, element, link)?,
                _ => {}
            }
        }
        Ok(())
    }

    /// A content control: a checkbox at the start of a paragraph makes it a task.
    fn control(
        &mut self,
        content: &mut Content,
        element: &Xml,
        link: Option<&Rc<Link>>,
    ) -> Result<(), OfficeError> {
        let checkbox = element.child("sdtPr").and_then(|properties| {
            let kids = properties.kids.iter();
            kids.into_iter()
                .find(|kid| kid.space == Space::Word14 && &*kid.name == "checkbox")
        });
        if let Some(checkbox) = checkbox
            && !content.has_text()
            && content.task.is_none()
        {
            let ticked = checkbox.kids.iter().any(|kid| {
                &*kid.name == "checked" && matches!(kid.attr14("val"), Some("1" | "true"))
            });
            content.task = Some(ticked);
            return Ok(());
        }
        self.inline(content, element, link)
    }

    fn equation(
        &mut self,
        content: &mut Content,
        element: &Xml,
        link: Option<&Rc<Link>>,
    ) -> Result<(), OfficeError> {
        let mut text = String::new();
        let mut stack = vec![element];
        while let Some(element) = stack.pop() {
            if element.space == Space::Math && &*element.name == "t" {
                text.push_str(&element.text);
            }
            stack.extend(element.kids.iter().rev());
        }
        if self.fields.hides() {
            return Ok(());
        }
        self.dropped.add("equations");
        let marks = link.map(|link| vec![link_mark(link)]).unwrap_or_default();
        self.text(content, &text, &marks)
    }

    fn hyperlink(&mut self, element: &Xml) -> Option<Rc<Link>> {
        let anchor = element.attr("anchor");
        let address = match element.rel("id") {
            Some(id) => {
                let external = self.rels.external(id);
                if external.is_none() {
                    self.dropped.add("links");
                    return None;
                }
                external
            }
            None => None,
        };
        let title = element.attr("tooltip");
        self.link(address.as_deref(), anchor, title)
    }

    fn field_link(&mut self, effect: Effect) -> Option<Rc<Link>> {
        match effect {
            Effect::Link {
                address,
                anchor,
                title,
            } => self.link(address.as_deref(), anchor.as_deref(), title.as_deref()),
            _ => None,
        }
    }

    /// Only an absolute `http`, `https`, `mailto` or `tel` address is kept.
    fn link(
        &mut self,
        address: Option<&str>,
        anchor: Option<&str>,
        title: Option<&str>,
    ) -> Option<Rc<Link>> {
        let Some(address) = address else {
            // A jump to a bookmark, which the document has none of.
            if anchor.is_some() {
                self.dropped.add("internalLinks");
            }
            return None;
        };
        let href = match anchor {
            Some(anchor) => cleaned(&format!("{address}#{anchor}")),
            None => cleaned(address),
        };
        if validate_url(&href).is_err() {
            self.dropped.add("links");
            return None;
        }
        if href.starts_with(['/', '#']) {
            self.dropped.add("internalLinks");
            return None;
        }
        let title = title.filter(|title| !title.is_empty()).map(|title| {
            let mut kept = title.to_owned();
            kept.truncate(fitting(title, MAX_TITLE_BYTES));
            kept
        });
        Some(Rc::new(Link { href, title }))
    }

    fn run(
        &mut self,
        content: &mut Content,
        run: &Xml,
        link: Option<&Rc<Link>>,
    ) -> Result<(), OfficeError> {
        let properties = run.child("rPr");
        let direct = RunLook::of(properties);
        let style = properties
            .and_then(|properties| properties.val("rStyle"))
            .map(|id| self.styles.get(id))
            .unwrap_or_default();
        let default = self.styles.run_default;
        let hidden = toggle(
            default.hidden,
            content.hidden,
            style.run.hidden,
            direct.hidden,
        );
        let mut run_of = Run {
            direct,
            style,
            properties,
            hidden,
            shown: false,
            counted: false,
        };
        self.run_content(content, run, &mut run_of, link)?;
        if run_of.shown && !content.code {
            self.formatting(properties);
        }
        Ok(())
    }

    fn run_content(
        &mut self,
        content: &mut Content,
        parent: &Xml,
        run: &mut Run<'_>,
        link: Option<&Rc<Link>>,
    ) -> Result<(), OfficeError> {
        for element in &parent.kids {
            if element.space != Space::Word {
                continue;
            }
            let text = match &*element.name {
                "rPr" => continue,
                "fldChar" => {
                    match self.fields.mark(element) {
                        Some(Effect::Contents) => self.dropped.add("tableOfContents"),
                        Some(effect) => {
                            let link = self.field_link(effect);
                            self.fields.set_link(link);
                        }
                        None => {}
                    }
                    continue;
                }
                "instrText" => {
                    self.fields.instruction(&element.text);
                    continue;
                }
                "commentReference" => {
                    self.dropped.add("comments");
                    continue;
                }
                "footnoteReference" | "endnoteReference" => {
                    self.dropped.add("footnotes");
                    continue;
                }
                "drawing" | "pict" => {
                    self.dropped.add(left_out_of(element));
                    continue;
                }
                "object" => {
                    self.dropped.add("embeddedObjects");
                    continue;
                }
                "t" => text_of(element),
                "tab" => "\t".to_owned(),
                "noBreakHyphen" => "\u{2011}".to_owned(),
                "sym" => match symbol(element) {
                    Some(symbol) => symbol.to_string(),
                    None => {
                        self.dropped.add("symbols");
                        continue;
                    }
                },
                "br" if matches!(element.attr("type"), Some("page" | "column")) => {
                    self.dropped.add("pageLayout");
                    continue;
                }
                "br" | "cr" => "\n".to_owned(),
                // Any other element of Word only wraps what it holds.
                _ => {
                    self.run_content(content, element, run, link)?;
                    continue;
                }
            };
            if text.is_empty() || self.fields.hides() {
                continue;
            }
            if run.hidden {
                if !run.counted {
                    self.dropped.add("hiddenText");
                    run.counted = true;
                }
                continue;
            }
            run.shown = true;
            let link = self.fields.link().or_else(|| link.cloned());
            let marks = self.marks(content, run, link.as_deref());
            if text == "\n" && !content.code {
                let node = self.node("hardBreak")?;
                content.open.push(node);
            } else {
                self.text(content, &text, &marks)?;
            }
        }
        Ok(())
    }

    fn marks(&self, content: &Content, run: &Run<'_>, link: Option<&Link>) -> Vec<PmMark> {
        if content.code {
            return Vec::new();
        }
        let linked = link.is_some();
        let mut marks: Vec<PmMark> = link.map(link_mark).into_iter().collect();
        // Code stands alone, except beside a link, where the link wins.
        if run.style.char_role == CharRole::Code && !linked {
            marks.push(mark("code"));
            return marks;
        }
        let default = self.styles.run_default;
        let character = match run.style.char_role {
            CharRole::Look => run.style.run,
            _ => RunLook::default(),
        };
        let (style, direct) = (content.style, run.direct);
        let on = |of: fn(RunLook) -> Option<bool>| {
            toggle(of(default), of(style), of(character), of(direct))
        };
        if on(|look| look.bold) {
            marks.push(mark("bold"));
        }
        if on(|look| look.italic) {
            marks.push(mark("italic"));
        }
        if on(|look| look.strike) || on(|look| look.double_strike) {
            marks.push(mark("strike"));
        }
        // A line under the text is a value, not a toggle: the nearest one wins.
        let underline = direct.underline.or(character.underline);
        if underline.or(style.underline).or(default.underline) == Some(true) {
            marks.push(mark("underline"));
        }
        marks
    }

    /// Lists the formatting of a run that the document has no mark for.
    fn formatting(&mut self, properties: Option<&Xml>) {
        let Some(properties) = properties else {
            return;
        };
        let set = |name: &str, plain: &[&str]| {
            properties
                .val(name)
                .is_some_and(|value| !plain.contains(&value))
        };
        let shaded = properties
            .child("shd")
            .and_then(|shade| shade.attr("fill"))
            .is_some_and(|fill| !matches!(fill, "auto" | "FFFFFF"));
        if set("color", &["auto", "000000"]) || set("highlight", &["none"]) || shaded {
            self.dropped.add("textColors");
        }
        let face = properties
            .child("rFonts")
            .is_some_and(|fonts| fonts.attr("ascii").or(fonts.attr("hAnsi")).is_some());
        if face || properties.child("sz").is_some() {
            self.dropped.add("fonts");
        }
        if set("vertAlign", &["baseline"]) {
            self.dropped.add("superSubscript");
        }
    }

    /// Adds text to the block being filled, starting the next block when this one is full.
    pub(super) fn text(
        &mut self,
        content: &mut Content,
        mut text: &str,
        marks: &[PmMark],
    ) -> Result<(), OfficeError> {
        while !text.is_empty() {
            let room = self
                .limits
                .max_textblock_bytes
                .saturating_sub(content.bytes);
            let take = fitting(text, room);
            if take == 0 {
                content.cut();
                continue;
            }
            let (piece, rest) = text.split_at(take);
            content.bytes += piece.len();
            match content.open.last_mut() {
                Some(last) if last.kind == "text" && last.marks == marks => {
                    last.text.get_or_insert_default().push_str(piece);
                }
                _ => {
                    let mut node = self.node("text")?;
                    node.text = Some(piece.to_owned());
                    node.marks = marks.to_vec();
                    content.open.push(node);
                }
            }
            text = rest;
        }
        Ok(())
    }
}

struct Run<'a> {
    direct: RunLook,
    style: Rc<Style>,
    properties: Option<&'a Xml>,
    hidden: bool,
    shown: bool,
    counted: bool,
}

/// What a `w:drawing` or a `w:pict` is listed as; none of them is read.
fn left_out_of(drawing: &Xml) -> &'static str {
    let chart = drawing
        .find("graphicData")
        .and_then(|data| data.attr("uri"))
        .is_some_and(|uri| uri.ends_with("/chart") || uri.ends_with("/chartex"));
    if drawing.find("txbxContent").is_some() {
        "textBoxes"
    } else if chart {
        "charts"
    } else if drawing.find("blip").or(drawing.find("imagedata")).is_some() {
        "images"
    } else {
        "drawings"
    }
}

/// The character of a `w:sym`, unless it is one of a symbol font's private ones.
fn symbol(element: &Xml) -> Option<char> {
    let code = u32::from_str_radix(element.attr("char")?, 16).ok()?;
    let private = (0xE000..=0xF8FF).contains(&code);
    let font = element.attr("font").unwrap_or_default();
    let drawn = ["Symbol", "Wingdings", "Webdings"]
        .iter()
        .any(|name| font.starts_with(name));
    char::from_u32(code).filter(|ch| !private && !drawn && *ch >= ' ')
}
