//! How a slide comes in.

use achilles_office::OfficeError;
use achilles_slide_codec::limits::{MAX_TRANSITION_MS, MIN_TRANSITION_MS};
use yrs::Any;

use super::Reader;
use super::deck::{map, num, text};
use super::dropped::{MEDIA, TRANSITIONS};
use super::xml::{self, Xml};

/// The `transition` of a slide whose part holds these bytes.
pub(crate) fn read(reader: &mut Reader<'_>, bytes: &[u8]) -> Result<Option<Any>, OfficeError> {
    // Most slides have none, and need no second reading.
    if !bytes.windows(10).any(|word| word == b"transition") {
        return Ok(None);
    }
    // PowerPoint 2010 says the exact length, and its newer effects, in a choice of its own.
    let page = xml::parse_newer(bytes)?;
    Ok(page.child("transition").and_then(|node| keys(reader, node)))
}

fn keys(reader: &mut Reader<'_>, node: &Xml) -> Option<Any> {
    let mut kind = None;
    // Turning by itself, which a deck does not do.
    let mut lost = node.attr("advTm").is_some();
    for effect in &node.kids {
        kind = match &*effect.name {
            "fade" => {
                lost |= effect.flag("thruBlk") == Some(true);
                Some("fade")
            }
            "push" | "wipe" => {
                // A deck moves to the left only.
                lost |= effect.attr("dir").is_some_and(|to| to != "l");
                Some(if &*effect.name == "push" {
                    "push"
                } else {
                    "wipe"
                })
            }
            "cut" | "extLst" => kind,
            "sndAc" => {
                reader.dropped.add(MEDIA);
                kind
            }
            _ => {
                lost = true;
                kind
            }
        };
    }
    if lost {
        reader.dropped.add(TRANSITIONS);
    }
    let mut keys = vec![("type", text(kind?))];
    let speed = node.attr("spd").and_then(|speed| match speed {
        "slow" => Some(1_000),
        "med" => Some(750),
        "fast" => Some(500),
        _ => None,
    });
    if let Some(ms) = node.int("dur").or(speed) {
        let held = ms.clamp(MIN_TRANSITION_MS.into(), MAX_TRANSITION_MS.into());
        keys.push(("ms", num(held)));
    }
    Some(map(keys))
}
