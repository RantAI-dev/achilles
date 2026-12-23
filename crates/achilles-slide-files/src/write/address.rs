//! The address of an outside link as a relationship `Target` may hold it. The Word writer of
//! achilles-office has the same rule, private there.

use std::net::Ipv6Addr;

/// A URL that passed the codec's rule, cleaned as that rule cleans it and written as a URI
/// reference (RFC 3986), which an Office reader insists on. Nothing for a path or fragment of this
/// application, which means nothing outside it.
pub(super) fn address(href: &str) -> Option<String> {
    let cleaned: String = href
        .trim_matches(|ch: char| ch <= ' ')
        .chars()
        .filter(|ch| !matches!(ch, '\t' | '\n' | '\r'))
        .collect();
    (!cleaned.starts_with(['/', '#'])).then(|| encoded(&forward_slashes(&cleaned)))
}

/// Every byte that may not stand where it does is percent-encoded; an escape already there is
/// kept.
fn encoded(address: &str) -> String {
    let brackets = ip_literal(address);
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
            written.push_str(&format!("%{byte:02X}"));
        }
    }
    written
}

/// A browser reads `\` as `/` before the query of an http or https address. Encoded as it
/// stands, the link could lead to another host.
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
