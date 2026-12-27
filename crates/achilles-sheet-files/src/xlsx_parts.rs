//! The rules of the XML parts of a workbook beside its sheets.

use achilles_office::OfficeError;
use achilles_sheet_calc::MAX_HASHES;
use achilles_sheet_codec::limits::{
    MAX_FORMULA_DEPTH, MAX_FORMULA_UTF16, MAX_NAME_LEN, MAX_NAMES, MAX_ORDER,
};
use quick_xml::Reader;
use quick_xml::events::{BytesEnd, BytesStart, Event};

use crate::left_out::LeftOut;
use crate::new_sheet::within;
use crate::xlsx_kept::escaped;
use crate::xlsx_lookups::Lookups;
use crate::xlsx_tokens::plain_range;
use crate::xlsx_xml::{Visit, attributes, invalid, local, rewrite, text_of, without};

/// The namespaces a tab names its relationship in: of a file as most programs write it, and of a
/// Strict one. The importer reads the first.
const RELATIONSHIPS: [&str; 2] = [
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "http://purl.oclc.org/ooxml/officeDocument/relationships",
];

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
    /// The part as the importer is to read it.
    pub(crate) xml: Vec<u8>,
    /// Whether dates count from 1904.
    pub(crate) date1904: bool,
    /// The relationship each tab names and its name, in the order of the tabs.
    pub(crate) tabs: Vec<(String, String)>,
    /// The defined names that stay, as the file has them.
    pub(crate) names: Vec<Name>,
    /// What the formulas may look up.
    pub(crate) lookups: Lookups,
    /// The tab and the name of each one left out here.
    pub(crate) hidden: Vec<(Option<usize>, String)>,
}

pub(crate) struct Name {
    pub(crate) name: String,
    /// The tab it is for, `None` for one of the whole workbook.
    pub(crate) tab: Option<usize>,
    pub(crate) text: String,
}

pub(crate) fn workbook(xml: &[u8], dropped: &mut LeftOut) -> Result<Book, OfficeError> {
    let mut date1904 = false;
    let mut names = Vec::new();
    let mut hidden = Vec::new();
    let mut tabs: Vec<(String, String)> = Vec::new();
    let mut lookups = Lookups::default();
    let mut namespaces = Namespaces::default();
    let out = rewrite(xml, false, |path, start, element| {
        namespaces.declare(path.len(), start)?;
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
                // A tab names its part once.
                let relationship = namespaces.relationship_of(start)?;
                if tabs.iter().any(|(one, _)| *one == relationship) {
                    return Err(OfficeError::Invalid);
                }
                let written = tab(start, &relationship)?;
                tabs.push((relationship, name));
                within(tabs.len(), MAX_ORDER)?;
                Visit::Replace(vec![written])
            }
            "definedName" => {
                let mut attributes = attributes(start)?;
                let name = attributes.remove("name").unwrap_or_default();
                if let Some(built_in) = name.strip_prefix("_xlnm.") {
                    // A filter is counted where its range is.
                    dropped.add("pageSetup", u64::from(built_in.starts_with("Print_")));
                    return Ok(Visit::Drop);
                }
                let text = text_of(element.events()?, "definedName")?;
                let tab = match attributes.remove("localSheetId") {
                    None => Some(None),
                    Some(at) => at.parse().ok().filter(|at| *at < tabs.len()).map(Some),
                };
                let Some(tab) = tab else {
                    dropped.add("definedNames", 1);
                    return Ok(Visit::Drop);
                };
                if name.chars().count() > MAX_NAME_LEN || too_big(&text) {
                    dropped.add("definedNames", 1);
                    hidden.push((tab, name));
                    within(hidden.len(), MAX_NAMES)?;
                    return Ok(Visit::Drop);
                }
                within(names.len() + 1, MAX_NAMES)?;
                lookups.name(&name);
                let written = defined_name(start, &name, tab, &text);
                names.push(Name { name, tab, text });
                Visit::Replace(written)
            }
            _ => Visit::Keep,
        })
    })?;
    Ok(Book {
        xml: out,
        date1904,
        tabs,
        names,
        lookups,
        hidden,
    })
}

/// The `<definedName>` the importer is to read. It takes a range for one only without `$`, and
/// decides by it what a formula takes of the name.
fn defined_name(
    start: &BytesStart<'_>,
    name: &str,
    tab: Option<usize>,
    text: &str,
) -> Vec<Event<'static>> {
    let element = String::from_utf8_lossy(start.name().as_ref()).into_owned();
    let mut tag = BytesStart::new(element.clone());
    tag.push_attribute(("name", name));
    if let Some(tab) = tab {
        tag.push_attribute(("localSheetId", tab.to_string().as_str()));
    }
    let text = plain_range(text).unwrap_or_else(|| text.to_owned());
    vec![
        Event::Start(tag),
        Event::Text(escaped(&text)),
        Event::End(BytesEnd::new(element)),
    ]
}

/// The prefixes in force, each with the depth of the element that declares it.
#[derive(Default)]
struct Namespaces(Vec<(usize, Vec<u8>, String)>);

impl Namespaces {
    /// Takes up what the element at `depth` declares, and forgets what ended before it.
    fn declare(&mut self, depth: usize, start: &BytesStart<'_>) -> Result<(), OfficeError> {
        while self.0.last().is_some_and(|(at, _, _)| *at >= depth) {
            self.0.pop();
        }
        for attribute in start.attributes() {
            let attribute = attribute.map_err(invalid)?;
            if let Some(prefix) = attribute.key.as_ref().strip_prefix(b"xmlns:") {
                let uri = attribute.unescape_value().map_err(invalid)?;
                self.0.push((depth, prefix.to_vec(), uri.into_owned()));
            }
        }
        Ok(())
    }

    /// The relationship a `<sheet>` names: the one `id` of a relationship namespace.
    fn relationship_of(&self, start: &BytesStart<'_>) -> Result<String, OfficeError> {
        let mut found = None;
        for attribute in start.attributes() {
            let attribute = attribute.map_err(invalid)?;
            let Some(prefix) = attribute.key.prefix() else {
                continue;
            };
            let declared = self
                .0
                .iter()
                .rev()
                .find(|(_, one, _)| one == prefix.as_ref());
            let related = declared.is_some_and(|(_, _, uri)| RELATIONSHIPS.contains(&uri.as_str()));
            if attribute.key.local_name().as_ref() == b"id" && related {
                let value = attribute.unescape_value().map_err(invalid)?.into_owned();
                if found.replace(value).is_some() {
                    return Err(OfficeError::Invalid);
                }
            }
        }
        found.ok_or(OfficeError::Invalid)
    }
}

/// The `<sheet>` the importer is to read: our reading of it and nothing else.
fn tab(start: &BytesStart<'_>, relationship: &str) -> Result<Event<'static>, OfficeError> {
    let element = String::from_utf8_lossy(start.name().as_ref()).into_owned();
    let mut tag = BytesStart::new(element);
    let attributes = attributes(start)?;
    for key in ["name", "sheetId", "state"] {
        if let Some(value) = attributes.get(key) {
            tag.push_attribute((key, value.as_str()));
        }
    }
    tag.push_attribute(("xmlns:r", RELATIONSHIPS[0]));
    tag.push_attribute(("r:id", relationship));
    Ok(Event::Empty(tag))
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

/// Whether a formula is past the limits of one the importer parses.
pub(crate) fn too_big(formula: &str) -> bool {
    if formula.encode_utf16().count() > MAX_FORMULA_UTF16 {
        return true;
    }
    let mut depth = 0_usize;
    let mut marks = 0_usize;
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
            (None, '#') => {
                marks += 1;
                if marks > MAX_HASHES {
                    return true;
                }
            }
            (None, _) => {}
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_formula_holds_a_limited_number_of_marks() {
        let marks = |count| vec!["#N/A"; count].join("&");
        assert!(!too_big(&marks(MAX_HASHES)));
        assert!(too_big(&marks(MAX_HASHES + 1)));
        assert!(!too_big(&format!("\"{}\"", "#".repeat(2 * MAX_HASHES))));
    }
}
