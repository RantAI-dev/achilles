//! The rules of the XML parts of a workbook beside its sheets.

use std::collections::HashMap;

use achilles_office::OfficeError;
use achilles_sheet_codec::limits::{
    MAX_FORMULA_DEPTH, MAX_FORMULA_UTF16, MAX_NAME_LEN, MAX_NAMES, MAX_ORDER,
};
use quick_xml::Reader;
use quick_xml::events::{BytesStart, Event};

use crate::left_out::LeftOut;
use crate::new_sheet::within;
use crate::xlsx_lookups::Lookups;
use crate::xlsx_xml::{Visit, attributes, invalid, local, rewrite, text_of, without};

/// What says how a text sounds, which is no part of the text.
pub(crate) const PHONETIC: [&str; 2] = ["rPh", "phoneticPr"];

/// How many elements are named `name`.
pub(crate) fn count(xml: &[u8], name: &str) -> Result<u64, OfficeError> {
    let mut reader = Reader::from_reader(xml);
    let mut found = 0;
    loop {
        match reader.read_event().map_err(invalid)? {
            Event::Eof => return Ok(found),
            Event::Start(start) | Event::Empty(start)
                if start.local_name().as_ref() == name.as_bytes() =>
            {
                found += 1;
            }
            _ => {}
        }
    }
}

/// What the workbook part says of the other parts.
pub(crate) struct Book {
    /// The part without the names the reader must not parse.
    pub(crate) xml: Vec<u8>,
    /// Whether dates count from 1904.
    pub(crate) date1904: bool,
    /// The name of each tab, by the relationship it names.
    pub(crate) tabs: HashMap<String, String>,
    /// The defined names that stay.
    pub(crate) lookups: Lookups,
}

pub(crate) fn workbook(xml: &[u8], dropped: &mut LeftOut) -> Result<Book, OfficeError> {
    let mut date1904 = false;
    let mut names = 0;
    let mut tabs = HashMap::new();
    let mut lookups = Lookups::default();
    let out = rewrite(xml, false, |_, start, element| {
        Ok(match local(start).as_str() {
            "workbookPr" => {
                let value = attributes(start)?.remove("date1904");
                date1904 = matches!(value.as_deref(), Some("1" | "true"));
                Visit::Keep
            }
            "workbookProtection" => {
                dropped.add("protection", u64::from(!attributes(start)?.is_empty()));
                Visit::Keep
            }
            "sheet" => {
                let name = attributes(start)?.remove("name").unwrap_or_default();
                if name.chars().count() > MAX_NAME_LEN {
                    return Err(OfficeError::PayloadTooLarge);
                }
                // The importer reads a part once for each tab that names it.
                if tabs.insert(relationship_of(start)?, name).is_some() {
                    return Err(OfficeError::Invalid);
                }
                within(tabs.len(), MAX_ORDER)?;
                Visit::Keep
            }
            "definedName" => {
                let name = attributes(start)?.remove("name").unwrap_or_default();
                if let Some(built_in) = name.strip_prefix("_xlnm.") {
                    // A filter is counted where its range is.
                    dropped.add("pageSetup", u64::from(built_in.starts_with("Print_")));
                    Visit::Drop
                } else if name.chars().count() > MAX_NAME_LEN
                    || too_big(&text_of(element.events()?, "definedName")?)
                {
                    dropped.add("formulas", 1);
                    Visit::Drop
                } else {
                    names += 1;
                    within(names, MAX_NAMES)?;
                    lookups.name(&name);
                    // Its events are read by now, so it is written from them.
                    Visit::Replace(element.events()?.to_vec())
                }
            }
            _ => Visit::Keep,
        })
    })?;
    Ok(Book {
        xml: out,
        date1904,
        tabs,
        lookups,
    })
}

/// The relationship a `<sheet>` names.
fn relationship_of(start: &BytesStart<'_>) -> Result<String, OfficeError> {
    for attribute in start.attributes() {
        let attribute = attribute.map_err(invalid)?;
        if attribute.key.prefix().is_some() && attribute.key.local_name().as_ref() == b"id" {
            return Ok(attribute.unescape_value().map_err(invalid)?.into_owned());
        }
    }
    Err(OfficeError::Invalid)
}

/// The name of a table and how many columns it has. The name is compared as a defined name is.
pub(crate) fn table(xml: &[u8]) -> Result<(String, u64), OfficeError> {
    let mut reader = Reader::from_reader(xml);
    let mut name = None;
    loop {
        match reader.read_event().map_err(invalid)? {
            Event::Eof => break,
            Event::Start(start) | Event::Empty(start) if name.is_none() => {
                name = Some(attributes(&start)?.remove("name").unwrap_or_default());
            }
            _ => {}
        }
    }
    let name = name.unwrap_or_default();
    if name.chars().count() > MAX_NAME_LEN {
        return Err(OfficeError::PayloadTooLarge);
    }
    Ok((name, count(xml, "tableColumn")?))
}

/// The sections of a style sheet without which the importer gives up on the whole file.
const STYLE_SECTIONS: [&str; 6] = [
    "fonts",
    "fills",
    "borders",
    "cellStyleXfs",
    "cellXfs",
    "cellStyles",
];

/// The style sheet with flags that are switched off taken out, as the importer reads `<b val="0"/>`
/// as bold, and with the sections it needs.
pub(crate) fn styles(xml: &[u8], dropped: &mut LeftOut) -> Result<Vec<u8>, OfficeError> {
    let mut missing = STYLE_SECTIONS.to_vec();
    let mut out = rewrite(xml, false, |path, start, element| {
        let name = local(start);
        if path.len() == 1 {
            missing.retain(|section| *section != name);
        }
        let parent = path.last().map(String::as_str);
        let value = |key: &str| Ok::<_, OfficeError>(attributes(start)?.remove(key));
        let lost = match name.as_str() {
            "b" | "i" | "u" | "strike" if parent == Some("font") => {
                let off = matches!(value("val")?.as_deref(), Some("0" | "false" | "none"));
                return Ok(if off { Visit::Drop } else { Visit::Keep });
            }
            "vertAlign" if parent == Some("font") => {
                value("val")?.is_some_and(|raised| raised != "baseline")
            }
            // The importer reads a size that is not whole as 11.
            "sz" if parent == Some("font") => {
                let size = value("val")?.and_then(|size| size.parse::<f64>().ok());
                let Some(size) = size.filter(|size| size.is_finite()) else {
                    return Ok(Visit::Keep);
                };
                dropped.add("styles", u64::from(size.fract() != 0.0));
                let mut whole = BytesStart::new("sz");
                whole.push_attribute(("val", size.round().to_string().as_str()));
                return Ok(Visit::Replace(vec![Event::Empty(whole)]));
            }
            // The importer takes the colour of any pattern for the colour of the cell.
            "patternFill" if path.get(1).is_some_and(|section| section == "fills") => {
                let pattern = value("patternType")?;
                if pattern.as_deref() == Some("solid") {
                    return Ok(Visit::Keep);
                }
                let events = element.events()?;
                let none = matches!(pattern.as_deref(), None | Some("none"));
                // The colour of a pattern's own lines goes. Behind them, the one that stands
                // for the background of the window is no colour, and the importer reads it
                // as black.
                let mut lost = vec!["fgColor"];
                if none || window_background(events)? {
                    lost.push("bgColor");
                }
                let coloured = holds(events, b"fgColor") || holds(events, b"bgColor");
                dropped.add("styles", u64::from(!none && coloured));
                return Ok(Visit::Replace(without(events, &lost)));
            }
            // The importer reads any line it has no name for as a thin one.
            "left" | "right" | "top" | "bottom" if parent == Some("border") => !matches!(
                value("style")?.as_deref(),
                None | Some("none" | "thin" | "medium" | "thick" | "double")
            ),
            "alignment" => {
                let attributes = attributes(start)?;
                ["textRotation", "indent", "shrinkToFit"].iter().any(|key| {
                    attributes
                        .get(*key)
                        .is_some_and(|v| v != "0" && v != "false")
                })
            }
            "gradientFill" => true,
            _ => false,
        };
        dropped.add("styles", u64::from(lost));
        Ok(Visit::Keep)
    })?;
    let end = out.windows(2).rposition(|pair| pair == b"</");
    let added: String = missing.iter().map(|name| format!("<{name}/>")).collect();
    let end = end.ok_or(OfficeError::Invalid)?;
    out.splice(end..end, added.into_bytes());
    Ok(out)
}

fn window_background(events: &[Event<'_>]) -> Result<bool, OfficeError> {
    for event in events {
        if let Event::Start(start) | Event::Empty(start) = event
            && local(start) == "bgColor"
            && attributes(start)?.get("indexed").is_some_and(|i| i == "65")
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The shared strings without their phonetic text, and how many they are. The rich ones are
/// counted as left out.
pub(crate) fn strings(xml: &[u8], dropped: &mut LeftOut) -> Result<(Vec<u8>, usize), OfficeError> {
    let mut count = 0;
    let out = rewrite(xml, false, |_, start, element| {
        if local(start) != "si" {
            return Ok(Visit::Keep);
        }
        count += 1;
        let string = without(element.events()?, &PHONETIC);
        dropped.add("richText", u64::from(holds(&string, b"r")));
        Ok(Visit::Replace(string))
    })?;
    Ok((out, count))
}

pub(crate) fn holds(events: &[Event<'_>], name: &[u8]) -> bool {
    events.iter().any(|event| {
        matches!(event, Event::Start(start) | Event::Empty(start) if start.local_name().as_ref() == name)
    })
}

/// A formula the importer must not parse: its parser and printer recurse with the formula.
pub(crate) fn too_big(formula: &str) -> bool {
    if formula.encode_utf16().count() > MAX_FORMULA_UTF16 {
        return true;
    }
    let mut depth = 0_usize;
    let mut quote = None;
    for c in formula.chars() {
        match (quote, c) {
            (Some(open), c) if c == open => quote = None,
            (Some(_), _) => {}
            (None, '"' | '\'') => quote = Some(c),
            (None, '(' | '{') => {
                depth += 1;
                if depth > MAX_FORMULA_DEPTH {
                    return true;
                }
            }
            (None, ')' | '}') => depth = depth.saturating_sub(1),
            (None, _) => {}
        }
    }
    false
}
