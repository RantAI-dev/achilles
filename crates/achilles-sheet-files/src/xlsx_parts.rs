//! The rules of the XML parts of a workbook beside its sheets.

use std::collections::{HashMap, HashSet};

use achilles_office::OfficeError;
use achilles_sheet_codec::limits::{MAX_FORMULA_DEPTH, MAX_FORMULA_UTF16, MAX_NAMES, MAX_ORDER};
use quick_xml::Reader;
use quick_xml::events::Event;

use crate::left_out::LeftOut;
use crate::new_sheet::within;
use crate::xlsx_xml::{Visit, attributes, invalid, local, rewrite, text_of};

/// The attributes of every element named `name`.
pub(crate) fn elements(
    xml: &[u8],
    name: &str,
) -> Result<Vec<HashMap<String, String>>, OfficeError> {
    let mut reader = Reader::from_reader(xml);
    let mut found = Vec::new();
    loop {
        match reader.read_event().map_err(invalid)? {
            Event::Eof => return Ok(found),
            Event::Start(start) | Event::Empty(start) if local(&start) == name => {
                found.push(attributes(&start)?);
            }
            _ => {}
        }
    }
}

pub(crate) fn count(xml: &[u8], name: &str) -> Result<u64, OfficeError> {
    Ok(elements(xml, name)?.len() as u64)
}

/// The workbook part without the names the reader must not parse, and whether dates count from
/// 1904.
pub(crate) fn workbook(xml: &[u8], dropped: &mut LeftOut) -> Result<(Vec<u8>, bool), OfficeError> {
    let mut date1904 = false;
    let mut names = 0;
    let mut tabs = HashSet::new();
    let out = rewrite(xml, |_, start, element| {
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
                // The importer reads a part once for each tab that names it.
                let id = start
                    .attributes()
                    .flatten()
                    .find(|a| a.key.prefix().is_some() && a.key.local_name().as_ref() == b"id")
                    .map(|a| a.value.into_owned());
                if !tabs.insert(id) {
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
                } else if too_big(&text_of(element.events()?, "definedName")?) {
                    dropped.add("formulas", 1);
                    Visit::Drop
                } else {
                    names += 1;
                    within(names, MAX_NAMES)?;
                    // Its events are read by now, so it is written from them.
                    Visit::Replace(element.events()?.to_vec())
                }
            }
            _ => Visit::Keep,
        })
    })?;
    Ok((out, date1904))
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
    let mut out = rewrite(xml, |path, start, _| {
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

/// How many shared strings there are; the rich ones are counted as left out.
pub(crate) fn strings(xml: &[u8], dropped: &mut LeftOut) -> Result<usize, OfficeError> {
    let mut count = 0;
    rewrite(xml, |_, start, element| {
        if local(start) != "si" {
            return Ok(Visit::Keep);
        }
        count += 1;
        dropped.add("richText", u64::from(holds(element.events()?, b"r")));
        Ok(Visit::Drop)
    })?;
    Ok(count)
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
