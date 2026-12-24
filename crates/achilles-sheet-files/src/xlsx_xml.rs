//! Copying the XML of a part while elements are dropped or changed. The input has passed
//! `achilles_office::validate_xml`: one root, matched ends, bounded depth, no entities of its own.

use std::collections::HashMap;

use achilles_office::OfficeError;
use achilles_office::ooxml::xml_in::MAX_PART_ATTRIBUTES;
use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, Writer};

use crate::new_sheet::within;

/// The most events of one element that is kept: more than the longest text a cell holds needs
/// with a format run for every character.
const MAX_ELEMENT_EVENTS: usize = 500_000;
/// The most elements of a part the importer gets, cells apart, as it builds a tree of them: four
/// times what 250,000 shared strings need.
const MAX_PART_ELEMENTS: usize = 2_000_000;

/// What becomes of one element.
pub(crate) enum Visit<'a> {
    Keep,
    /// Kept, with this start tag in place of its own.
    Reopen(BytesStart<'a>),
    /// Left out with all it holds.
    Drop,
    /// Left out, and these events written in its place.
    Replace(Vec<Event<'a>>),
}

pub(crate) fn invalid<E>(_: E) -> OfficeError {
    OfficeError::Invalid
}

/// The events of the element `start` opens, `start` and its end included.
pub(crate) fn subtree<'a>(
    reader: &mut Reader<&'a [u8]>,
    start: BytesStart<'a>,
) -> Result<Vec<Event<'a>>, OfficeError> {
    let mut events = vec![Event::Start(start)];
    let mut depth = 1_u32;
    while depth > 0 {
        let event = reader.read_event().map_err(invalid)?;
        match &event {
            Event::Start(_) => depth += 1,
            Event::End(_) => depth -= 1,
            Event::Eof => return Err(OfficeError::Invalid),
            _ => {}
        }
        within(events.len() + 1, MAX_ELEMENT_EVENTS)?;
        events.push(event);
    }
    Ok(events)
}

/// What a part the importer gets adds up to, as it builds a tree of it.
#[derive(Default)]
struct Tree {
    elements: usize,
    attributes: usize,
}

impl Tree {
    fn add(&mut self, start: &BytesStart<'_>) -> Result<(), OfficeError> {
        self.elements += 1;
        self.attributes += start.attributes().count();
        within(self.elements, MAX_PART_ELEMENTS)?;
        within(self.attributes, MAX_PART_ATTRIBUTES)
    }
}

/// Refuses a part with more in it than an honest one, before the importer gets it. [`rewrite`]
/// does the same for what it writes.
pub(crate) fn bounded(xml: &[u8]) -> Result<(), OfficeError> {
    let mut reader = Reader::from_reader(xml);
    let mut tree = Tree::default();
    loop {
        match reader.read_event().map_err(invalid)? {
            Event::Eof => return Ok(()),
            Event::Start(start) | Event::Empty(start) => tree.add(&start)?,
            _ => {}
        }
    }
}

/// `xml` with `visit` asked about each element: the local names of its ancestors, its start tag,
/// and all of its events, which it reads only when it asks for them.
pub(crate) fn rewrite<'a>(
    xml: &'a [u8],
    // Whether the cells of `<sheetData>` stand apart, which have their own limit.
    cells_apart: bool,
    mut visit: impl FnMut(
        &[String],
        &BytesStart<'a>,
        &mut Element<'_, 'a>,
    ) -> Result<Visit<'a>, OfficeError>,
) -> Result<Vec<u8>, OfficeError> {
    let mut reader = Reader::from_reader(xml);
    let mut writer = Writer::new(Vec::with_capacity(xml.len()));
    let mut path: Vec<String> = Vec::new();
    let mut tree = Tree::default();
    loop {
        let event = reader.read_event().map_err(invalid)?;
        let written = match event {
            Event::Eof => return Ok(writer.into_inner()),
            Event::Start(ref start) | Event::Empty(ref start) => {
                let open = matches!(event, Event::Start(_));
                let mut element = Element {
                    reader: &mut reader,
                    start: start.clone(),
                    open,
                    events: None,
                    walked: false,
                };
                let visited = visit(&path, start, &mut element)?;
                let read = element.events.is_some() || element.walked;
                let cell = cells_apart
                    && path.get(1).is_some_and(|section| section == "sheetData")
                    && start.local_name().as_ref() == b"c";
                if !cell {
                    match &visited {
                        Visit::Keep => tree.add(start)?,
                        Visit::Reopen(tag) => tree.add(tag)?,
                        Visit::Drop => {}
                        Visit::Replace(events) => {
                            for one in events {
                                if let Event::Start(one) | Event::Empty(one) = one {
                                    tree.add(one)?;
                                }
                            }
                        }
                    }
                }
                let kept = |tag: BytesStart<'a>, path: &mut Vec<String>| {
                    if read {
                        return Err(OfficeError::Internal("a read element kept".to_owned()));
                    }
                    Ok(Some(if open {
                        path.push(local(&tag));
                        Event::Start(tag)
                    } else {
                        Event::Empty(tag)
                    }))
                };
                match visited {
                    Visit::Keep => kept(start.clone(), &mut path)?,
                    Visit::Reopen(tag) => kept(tag, &mut path)?,
                    Visit::Drop => {
                        if !read {
                            element.walk(|_| Ok(()))?;
                        }
                        None
                    }
                    Visit::Replace(events) => {
                        element.events()?;
                        for one in events {
                            writer.write_event(one).map_err(invalid)?;
                        }
                        None
                    }
                }
            }
            Event::End(end) => {
                path.pop();
                Some(Event::End(end))
            }
            other => Some(other),
        };
        if let Some(event) = written {
            writer.write_event(event).map_err(invalid)?;
        }
    }
}

/// The element a visit is about.
pub(crate) struct Element<'r, 'a> {
    reader: &'r mut Reader<&'a [u8]>,
    start: BytesStart<'a>,
    open: bool,
    events: Option<Vec<Event<'a>>>,
    /// Read past without its events kept.
    walked: bool,
}

impl<'a> Element<'_, 'a> {
    /// Whether it has an end tag, so it may hold something.
    pub(crate) fn is_open(&self) -> bool {
        self.open
    }

    /// Its first child named `name`, looked at without reading on.
    pub(crate) fn first_inside(&self, name: &str) -> Result<Option<BytesStart<'a>>, OfficeError> {
        if !self.open {
            return Ok(None);
        }
        let mut ahead = self.reader.clone();
        let mut depth = 0_u32;
        loop {
            match ahead.read_event().map_err(invalid)? {
                Event::Start(start) | Event::Empty(start)
                    if depth == 0 && start.local_name().as_ref() == name.as_bytes() =>
                {
                    return Ok(Some(start));
                }
                Event::Start(_) => depth += 1,
                Event::End(_) if depth == 0 => return Ok(None),
                Event::End(_) => depth -= 1,
                Event::Eof => return Err(OfficeError::Invalid),
                _ => {}
            }
        }
    }

    /// Reads on past it and keeps none of it, showing `each` its start tags, its own first.
    pub(crate) fn walk(
        &mut self,
        mut each: impl FnMut(&BytesStart<'a>) -> Result<(), OfficeError>,
    ) -> Result<(), OfficeError> {
        each(&self.start)?;
        let mut depth = u32::from(self.open);
        while depth > 0 {
            match self.reader.read_event().map_err(invalid)? {
                Event::Start(start) => {
                    depth += 1;
                    each(&start)?;
                }
                Event::Empty(start) => each(&start)?,
                Event::End(_) => depth -= 1,
                Event::Eof => return Err(OfficeError::Invalid),
                _ => {}
            }
        }
        self.walked = true;
        Ok(())
    }

    /// All of its events. Reads them on the first call.
    pub(crate) fn events(&mut self) -> Result<&[Event<'a>], OfficeError> {
        if self.events.is_none() {
            self.events = Some(if self.open {
                subtree(self.reader, self.start.clone())?
            } else {
                vec![Event::Empty(self.start.clone())]
            });
        }
        Ok(self.events.as_deref().unwrap_or_default())
    }
}

/// The first child named `name` of the element whose `events` these are, with all it holds.
pub(crate) fn subtree_of<'e, 'a>(events: &'e [Event<'a>], name: &str) -> Option<&'e [Event<'a>]> {
    let named = |start: &BytesStart<'_>| start.local_name().as_ref() == name.as_bytes();
    let mut depth = 0_u32;
    let mut from = None;
    for (at, event) in events.iter().enumerate() {
        match event {
            Event::Empty(start) if depth == 1 && named(start) => return events.get(at..=at),
            Event::Start(start) => {
                if depth == 1 && named(start) {
                    from = Some(at);
                }
                depth += 1;
            }
            Event::End(_) => {
                depth = depth.saturating_sub(1);
                if depth == 1
                    && let Some(from) = from
                {
                    return events.get(from..=at);
                }
            }
            _ => {}
        }
    }
    None
}

/// `events` without the elements of these names and all they hold.
pub(crate) fn without<'a>(events: &[Event<'a>], names: &[&str]) -> Vec<Event<'a>> {
    let named = |start: &BytesStart<'_>| {
        let local = start.local_name();
        names.iter().any(|name| local.as_ref() == name.as_bytes())
    };
    let mut depth = 0_u32;
    let mut kept = Vec::with_capacity(events.len());
    for event in events {
        match event {
            Event::Start(start) if depth > 0 || named(start) => depth += 1,
            Event::End(_) if depth > 0 => depth -= 1,
            Event::Empty(start) if named(start) => {}
            _ if depth > 0 => {}
            _ => kept.push(event.clone()),
        }
    }
    kept
}

pub(crate) fn local(start: &BytesStart<'_>) -> String {
    String::from_utf8_lossy(start.local_name().as_ref()).into_owned()
}

/// The attributes without a namespace prefix, decoded.
pub(crate) fn attributes(start: &BytesStart<'_>) -> Result<HashMap<String, String>, OfficeError> {
    start
        .attributes()
        .filter_map(|attribute| {
            let attribute = attribute.map_err(invalid);
            attribute
                .and_then(|a| {
                    if a.key.prefix().is_some() {
                        return Ok(None);
                    }
                    let key = String::from_utf8_lossy(a.key.as_ref()).into_owned();
                    let value = a.unescape_value().map_err(invalid)?;
                    Ok(Some((key, value.into_owned())))
                })
                .transpose()
        })
        .collect()
}

/// The character data of `events` inside elements named `of`, references resolved.
pub(crate) fn text_of(events: &[Event<'_>], of: &str) -> Result<String, OfficeError> {
    // How deep in an element named `of`: what stands in one of its own elements is its text too.
    let mut depth = 0_u32;
    let mut text = String::new();
    for event in events {
        let inside = depth > 0;
        match event {
            Event::Start(start) if inside || start.local_name().as_ref() == of.as_bytes() => {
                depth += 1;
            }
            Event::End(_) if inside => depth -= 1,
            Event::Text(part) if inside => text += &part.decode().map_err(invalid)?,
            Event::CData(part) if inside => text += &part.decode().map_err(invalid)?,
            Event::GeneralRef(reference) if inside => {
                if let Some(c) = reference.resolve_char_ref().map_err(invalid)? {
                    text.push(c);
                } else {
                    let name = reference.decode().map_err(invalid)?;
                    let known = quick_xml::escape::resolve_predefined_entity(&name);
                    text += known.ok_or(OfficeError::UnsafeXml)?;
                }
            }
            _ => {}
        }
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::panic, reason = "tests")]

    use super::*;

    #[test]
    fn the_text_of_an_element_goes_on_after_one_inside_it() {
        let mut reader = Reader::from_reader("<f>a<b>x</b>c<b/>d</f>".as_bytes());
        let Event::Start(start) = reader.read_event().unwrap() else {
            panic!("no start");
        };
        let events = subtree(&mut reader, start).unwrap();
        assert_eq!(text_of(&events, "f").unwrap(), "axcd");
    }
}
