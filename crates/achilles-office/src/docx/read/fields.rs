//! Fields: a begin, an instruction, a separator, the result as last shown and an end, spread over
//! any number of runs and paragraphs. The result stays and the instruction goes.

use std::collections::HashSet;
use std::rc::Rc;

use crate::docx::read::runs::Link;
use crate::docx::read::xml::Xml;

/// The most fields open inside one another, and the most bytes of one instruction.
const MAX_OPEN: usize = 32;
const MAX_INSTRUCTION: usize = 4_096;

/// What the instruction of a field does to its result.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Effect {
    None,
    /// A `HYPERLINK`: the address it names, if any, the place in this file and the tooltip.
    Link {
        address: Option<String>,
        anchor: Option<String>,
        title: Option<String>,
    },
    /// A table of contents, whose result is page numbers.
    Contents,
}

#[derive(Default)]
struct Field {
    instruction: String,
    in_result: bool,
    /// A field that never ends changes nothing: its text stays as it is.
    closed: bool,
    contents: bool,
    link: Option<Rc<Link>>,
}

#[derive(Default)]
pub(super) struct Fields {
    open: Vec<Field>,
    /// Begins past [`MAX_OPEN`], whose ends are still to come.
    ignored: usize,
    /// The begins that have an end, by the address of their element.
    closed: HashSet<usize>,
}

fn key(element: &Xml) -> usize {
    std::ptr::from_ref(element) as usize
}

impl Fields {
    /// Finds the fields below `root` that do end.
    pub(super) fn scan(&mut self, root: &Xml) {
        let mut begins = Vec::new();
        let mut stack = vec![root];
        while let Some(element) = stack.pop() {
            if element.is("fldChar") {
                match element.attr("fldCharType") {
                    Some("begin") => begins.push(key(element)),
                    Some("end") => {
                        if let Some(begin) = begins.pop() {
                            self.closed.insert(begin);
                        }
                    }
                    _ => {}
                }
            }
            stack.extend(element.kids.iter().rev());
        }
    }

    /// Takes one `w:fldChar`. The separator of a field answers what its instruction does.
    pub(super) fn mark(&mut self, element: &Xml) -> Option<Effect> {
        match element.attr("fldCharType") {
            Some("begin") if self.open.len() >= MAX_OPEN => self.ignored += 1,
            Some("begin") => self.open.push(Field {
                closed: self.closed.contains(&key(element)),
                ..Field::default()
            }),
            Some("separate") if self.ignored == 0 => {
                if let Some(field) = self.open.last_mut()
                    && field.closed
                    && !field.in_result
                {
                    field.in_result = true;
                    let effect = effect_of(&field.instruction);
                    field.contents = effect == Effect::Contents;
                    return Some(effect);
                }
            }
            Some("end") if self.ignored > 0 => self.ignored -= 1,
            Some("end") => {
                self.open.pop();
            }
            _ => {}
        }
        None
    }

    /// Gives the innermost field the link of its result.
    pub(super) fn set_link(&mut self, link: Option<Rc<Link>>) {
        if let Some(field) = self.open.last_mut() {
            field.link = link;
        }
    }

    pub(super) fn instruction(&mut self, text: &str) {
        if self.ignored > 0 {
            return;
        }
        if let Some(field) = self.open.last_mut()
            && !field.in_result
            && field.instruction.len().saturating_add(text.len()) <= MAX_INSTRUCTION
        {
            field.instruction.push_str(text);
        }
    }

    /// Whether what is read now is not content: an instruction, or a table of contents.
    pub(super) fn hides(&self) -> bool {
        self.contents()
            || self
                .open
                .last()
                .is_some_and(|field| field.closed && !field.in_result)
    }

    pub(super) fn contents(&self) -> bool {
        self.open.iter().any(|field| field.contents)
    }

    /// The link of the innermost `HYPERLINK` around what is read now.
    pub(super) fn link(&self) -> Option<Rc<Link>> {
        self.open.iter().rev().find_map(|field| field.link.clone())
    }
}

/// The words of an instruction, a quoted one with its blanks.
fn words(instruction: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut chars = instruction.chars().peekable();
    while let Some(&first) = chars.peek() {
        if first.is_whitespace() {
            chars.next();
            continue;
        }
        let mut word = String::new();
        if first == '"' {
            chars.next();
            while let Some(ch) = chars.next() {
                match ch {
                    '"' => break,
                    // A backslash keeps the quote or backslash after it.
                    '\\' if matches!(chars.peek(), Some('"' | '\\')) => {
                        word.extend(chars.next());
                    }
                    other => word.push(other),
                }
            }
        } else {
            while let Some(ch) = chars.next_if(|ch| !ch.is_whitespace()) {
                word.push(ch);
            }
        }
        words.push(word);
    }
    words
}

/// What the instruction of a field, or of a `w:fldSimple`, does to its result.
pub(super) fn effect_of(instruction: &str) -> Effect {
    let mut words = words(instruction).into_iter();
    let name = words.next().unwrap_or_default();
    if name.eq_ignore_ascii_case("TOC") {
        return Effect::Contents;
    }
    if !name.eq_ignore_ascii_case("HYPERLINK") {
        return Effect::None;
    }
    let (mut address, mut anchor, mut title) = (None, None, None);
    while let Some(word) = words.next() {
        match word.as_str() {
            "\\l" => anchor = words.next(),
            "\\o" => title = words.next(),
            "\\t" => {
                words.next();
            }
            _ if word.starts_with('\\') => {}
            _ => address = address.or(Some(word)),
        }
    }
    Effect::Link {
        address,
        anchor,
        title,
    }
}
