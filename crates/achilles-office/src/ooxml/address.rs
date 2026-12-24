//! Where a link of a written file leads, and how its relationship `Target` spells it. One rule for
//! the Word and the PowerPoint writer.

use std::fmt::Write as _;
use std::net::Ipv6Addr;

use achilles_doc_codec::validate_url;

use crate::xml::is_xml_char;

/// Where a link leads once its address is cleaned the way a browser cleans it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Address {
    /// Outside, as a URI reference.
    External(String),
    /// A path or fragment of this application, which means nothing outside it.
    Internal,
    /// The URL rule of the documents does not allow it.
    Refused,
}

/// An address as a browser cleans it before it reads it: no blanks or controls at the ends and no
/// tab or line break inside.
#[must_use]
pub fn cleaned(href: &str) -> String {
    href.trim_matches(|ch: char| ch <= ' ')
        .chars()
        .filter(|ch| !matches!(ch, '\t' | '\n' | '\r'))
        .collect()
}

/// The rule is applied here too, so that no writer can forget it.
#[must_use]
pub fn address(href: &str) -> Address {
    let cleaned = cleaned(href);
    if validate_url(&cleaned).is_err() {
        Address::Refused
    } else if cleaned.starts_with(['/', '#']) {
        Address::Internal
    } else {
        let held = |ch| if is_xml_char(ch) { ch } else { ' ' };
        Address::External(uri_reference(
            &cleaned.chars().map(held).collect::<String>(),
        ))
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
