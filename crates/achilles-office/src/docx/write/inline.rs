//! Inline content to runs and hyperlinks.

use std::borrow::Cow;
use std::fmt::Write as _;
use std::net::Ipv6Addr;

use achilles_doc_codec::{PmMark, PmNode, validate_url};
use serde_json::Value;

use crate::docx::write::{DOCUMENT_PART, State, attr_str, clean, val};
use crate::error::OfficeError;
use crate::ooxml::relationship;
use crate::ooxml::xml_out::XmlWriter;

/// The character formatting of a run.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Look {
    bold: bool,
    italic: bool,
    strike: bool,
    underline: bool,
    code: bool,
}

impl Look {
    fn of(marks: &[PmMark]) -> Self {
        let has = |kind: &str| marks.iter().any(|mark| mark.kind == kind);
        Self {
            bold: has("bold"),
            italic: has("italic"),
            strike: has("strike"),
            underline: has("underline"),
            code: has("code"),
        }
    }

    /// What the run shows. Code that is not a link loses the marks beside it.
    fn shown(self, linked: bool) -> Self {
        if self.code && !linked {
            Self {
                code: true,
                ..Self::default()
            }
        } else {
            self
        }
    }
}

/// The `href` and `title` of a link mark.
type Link<'a> = (&'a str, Option<&'a str>);

struct Piece<'a> {
    text: Cow<'a, str>,
    look: Look,
    link: Option<Link<'a>>,
}

fn piece(node: &PmNode) -> Option<Piece<'_>> {
    let text = match node.kind.as_str() {
        "text" => Cow::Borrowed(node.text.as_deref()?),
        "hardBreak" => Cow::Borrowed("\n"),
        // The label only: the id is nothing to a reader of the file.
        "mention" => Cow::Owned(format!("@{}", attr_str(node, "label").unwrap_or("unknown"))),
        _ => return None,
    };
    let link = node
        .marks
        .iter()
        .find(|mark| mark.kind == "link")
        .and_then(|mark| {
            let attr = |name: &str| mark.attrs.get(name).and_then(Value::as_str);
            Some((attr("href")?, attr("title")))
        });
    Some(Piece {
        text,
        look: Look::of(&node.marks),
        link,
    })
}

/// Where a link leads once its address is cleaned the way a browser cleans it.
enum Address {
    External(String),
    /// A path or fragment of this application, which means nothing outside it.
    Internal,
    Refused,
}

fn address(href: &str) -> Address {
    let cleaned: String = href
        .trim_matches(|ch: char| ch <= ' ')
        .chars()
        .filter(|ch| !matches!(ch, '\t' | '\n' | '\r'))
        .collect();
    if validate_url(&cleaned).is_err() {
        Address::Refused
    } else if cleaned.starts_with(['/', '#']) {
        Address::Internal
    } else {
        Address::External(uri_reference(&clean(&cleaned)))
    }
}

/// The address as a relationship `Target` may hold it: every byte a URI reference (RFC 3986)
/// may not hold where it stands is percent-encoded. An escape already there is kept.
fn uri_reference(address: &str) -> String {
    let address = forward_slashes(address);
    let brackets = ip_literal(&address);
    let fragment = address.find('#');
    let bytes = address.as_bytes();
    let mut written = String::with_capacity(bytes.len());
    for (at, &byte) in bytes.iter().enumerate() {
        let held = match byte {
            b'%' => bytes
                .get(at + 1..at + 3)
                .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit)),
            // The first starts the fragment, which may not hold another.
            b'#' => fragment == Some(at),
            b'[' | b']' => brackets.is_some_and(|brackets| brackets.contains(&at)),
            _ => byte.is_ascii_alphanumeric() || b"-._~:/?@!$&'()*+,;=".contains(&byte),
        };
        if held {
            written.push(char::from(byte));
        } else {
            // Writing to a `String` cannot fail.
            let _ = write!(written, "%{byte:02X}");
        }
    }
    written
}

/// A browser reads `\` as `/` before the query of an http or https address. Encoded as it
/// stands, it would be part of a name, and the link could lead to another host.
fn forward_slashes(address: &str) -> String {
    let web = address.split_once(':').is_some_and(|(scheme, _)| {
        scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
    });
    let end = address.find(['?', '#']).unwrap_or(address.len());
    let (path, rest) = address.split_at(if web { end } else { 0 });
    format!("{}{rest}", path.replace('\\', "/"))
}

/// Where the brackets round an IP literal host stand, if the address has such a host.
fn ip_literal(address: &str) -> Option<[usize; 2]> {
    let (scheme, rest) = address.split_once(':')?;
    let authority = rest.strip_prefix("//")?.split(['/', '?', '#']).next()?;
    let host = authority.rsplit('@').next()?;
    let (inside, port) = host.strip_prefix('[')?.split_once(']')?;
    inside.parse::<Ipv6Addr>().ok()?;
    let open = scheme.len() + "://".len() + authority.len() - host.len();
    (port.is_empty() || port.starts_with(':')).then_some([open, open + 1 + inside.len()])
}

impl State {
    /// Writes the children of a textblock. Neighbours under one link share one hyperlink,
    /// and neighbours that look the same share one run.
    pub(super) fn inline(
        &mut self,
        w: &mut XmlWriter,
        nodes: &[PmNode],
    ) -> Result<(), OfficeError> {
        let pieces: Vec<Piece<'_>> = nodes.iter().filter_map(piece).collect();
        for group in pieces.chunk_by(|a, b| a.link == b.link) {
            let Some((href, title)) = group.first().and_then(|piece| piece.link) else {
                runs(w, group, false);
                continue;
            };
            match address(href) {
                Address::External(address) => {
                    let id = self.link(address)?;
                    let title = title.map(clean);
                    let mut attributes = vec![("r:id", id.as_str())];
                    if let Some(title) = &title {
                        attributes.push(("w:tooltip", title.as_str()));
                    }
                    w.element("w:hyperlink", &attributes, |w| runs(w, group, true));
                }
                Address::Internal => {
                    self.internal_links = self.internal_links.saturating_add(1);
                    runs(w, group, false);
                }
                Address::Refused => runs(w, group, false),
            }
        }
        Ok(())
    }

    fn link(&mut self, address: String) -> Result<String, OfficeError> {
        if let Some(id) = self.links.get(&address) {
            return Ok(id.clone());
        }
        let id = self.package.relate_external(
            Some(DOCUMENT_PART),
            &relationship::kind("hyperlink"),
            &address,
        )?;
        self.links.insert(address, id.clone());
        Ok(id)
    }
}

fn runs(w: &mut XmlWriter, pieces: &[Piece<'_>], linked: bool) {
    for run in pieces.chunk_by(|a, b| a.look.shown(linked) == b.look.shown(linked)) {
        let Some(look) = run.first().map(|piece| piece.look.shown(linked)) else {
            continue;
        };
        let text: String = run.iter().map(|piece| piece.text.as_ref()).collect();
        if text.is_empty() {
            continue;
        }
        w.element("w:r", &[], |w| {
            properties(w, look, linked);
            run_text(w, &text);
        });
    }
}

/// `w:rPr`, in the order of `CT_RPr`.
fn properties(w: &mut XmlWriter, look: Look, linked: bool) {
    let style = if linked {
        Some("Hyperlink")
    } else {
        look.code.then_some("InlineCode")
    };
    if style.is_none() && !(look.bold || look.italic || look.strike || look.underline) {
        return;
    }
    w.element("w:rPr", &[], |w| {
        if let Some(style) = style {
            val(w, "w:rStyle", style);
        }
        if look.bold {
            w.empty("w:b", &[]);
        }
        if look.italic {
            w.empty("w:i", &[]);
        }
        if look.strike {
            w.empty("w:strike", &[]);
        }
        if look.underline {
            val(w, "w:u", "single");
        }
    });
}

/// The inside of a run: text, with each newline as `w:br` and each tab as `w:tab`.
pub(super) fn run_text(w: &mut XmlWriter, text: &str) {
    let text = clean(&text.replace("\r\n", "\n"));
    for part in text.split_inclusive(['\n', '\r', '\t']) {
        let (words, mark) = match part.char_indices().next_back() {
            Some((at, mark @ ('\n' | '\r' | '\t'))) => (part.get(..at).unwrap_or(""), Some(mark)),
            _ => (part, None),
        };
        if !words.is_empty() {
            w.text_element_preserving_space("w:t", &[], words);
        }
        match mark {
            Some('\t') => w.empty("w:tab", &[]),
            Some(_) => w.empty("w:br", &[]),
            None => {}
        }
    }
}
