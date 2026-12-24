//! Copying the XML of a part while elements are dropped or changed. The input has passed
//! `achilles_office::validate_xml`: one root, matched ends, bounded depth, no entities of its own.

use std::collections::HashMap;

use achilles_office::OfficeError;
use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, Writer};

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
        events.push(event);
    }
    Ok(events)
}

/// `xml` with `visit` asked about each element: the local names of its ancestors, its start tag,
/// and all of its events, which it reads only when it asks for them.
pub(crate) fn rewrite<'a>(
    xml: &'a [u8],
    mut visit: impl FnMut(
        &[String],
        &BytesStart<'a>,
        &mut Element<'_, 'a>,
    ) -> Result<Visit<'a>, OfficeError>,
) -> Result<Vec<u8>, OfficeError> {
    let mut reader = Reader::from_reader(xml);
    let mut writer = Writer::new(Vec::with_capacity(xml.len()));
    let mut path: Vec<String> = Vec::new();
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
                };
                let visited = visit(&path, start, &mut element)?;
                let read = element.events.is_some();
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
                        element.events()?;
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
}

impl<'a> Element<'_, 'a> {
    /// Whether it has an end tag, so it may hold something.
    pub(crate) fn is_open(&self) -> bool {
        self.open
    }

    /// The first element named `name` inside it, looked at without reading on.
    pub(crate) fn first_inside(&self, name: &str) -> Result<Option<BytesStart<'a>>, OfficeError> {
        if !self.open {
            return Ok(None);
        }
        let mut ahead = self.reader.clone();
        let mut depth = 0_u32;
        loop {
            match ahead.read_event().map_err(invalid)? {
                Event::Start(start) | Event::Empty(start)
                    if start.local_name().as_ref() == name.as_bytes() =>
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

/// The first element named `name` in `events`, with all it holds.
pub(crate) fn subtree_of<'e, 'a>(events: &'e [Event<'a>], name: &str) -> Option<&'e [Event<'a>]> {
    let named = |start: &BytesStart<'_>| start.local_name().as_ref() == name.as_bytes();
    let at = events.iter().position(|event| match event {
        Event::Start(start) | Event::Empty(start) => named(start),
        _ => false,
    })?;
    let mut depth = 0_u32;
    for (end, event) in events.iter().enumerate().skip(at) {
        match event {
            Event::Start(_) => depth += 1,
            Event::End(_) => depth -= 1,
            _ => {}
        }
        if depth == 0 {
            return events.get(at..=end);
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
    let mut inside = false;
    let mut text = String::new();
    for event in events {
        match event {
            Event::Start(start) => inside = start.local_name().as_ref() == of.as_bytes(),
            Event::End(_) => inside = false,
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
