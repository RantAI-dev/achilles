//! The session cookie's round-trip: set on sign-in, clear on sign-out, read on every auth request.

use std::time::Duration;

use axum::http::{HeaderMap, HeaderValue, header};

/// The cookie name. Not `__Host-`, which would forbid the `ACHILLES_COOKIE_SECURE=false` local
/// trials that docs/cutover.md keeps possible.
pub(crate) const SESSION_COOKIE: &str = "achilles_session";

/// Appends the `Set-Cookie` that starts a session. Host-only on purpose: no `Domain` attribute.
pub(crate) fn set_session(
    headers: &mut HeaderMap,
    token: &str,
    ttl: Duration,
    cookie_secure: bool,
) {
    let mut value = format!(
        "{SESSION_COOKIE}={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={}",
        ttl.as_secs()
    );
    push_secure(&mut value, cookie_secure);
    append(headers, &value);
}

/// Appends the `Set-Cookie` that removes the session cookie from the browser.
pub(crate) fn clear_session(headers: &mut HeaderMap, cookie_secure: bool) {
    let mut value = format!("{SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
    push_secure(&mut value, cookie_secure);
    append(headers, &value);
}

fn push_secure(value: &mut String, cookie_secure: bool) {
    if cookie_secure {
        value.push_str("; Secure");
    }
}

fn append(headers: &mut HeaderMap, value: &str) {
    if let Ok(parsed) = HeaderValue::from_str(value) {
        headers.append(header::SET_COOKIE, parsed);
    }
}

/// The first `achilles_session` value in the request's cookies. Any value counts, even a malformed
/// one: the auth service decides whether it names a live session.
pub(crate) fn session_token(headers: &HeaderMap) -> Option<&str> {
    pairs(headers).find_map(|(name, value)| (name == SESSION_COOKIE).then_some(value))
}

/// Whether any `achilles_session` cookie rides on the request, whatever its value. The Origin guard
/// uses presence, not validity, so a dead session still gets cross-site protection.
pub(crate) fn is_present(headers: &HeaderMap) -> bool {
    session_token(headers).is_some()
}

/// Parses `(name, value)` pairs from every `Cookie` header of the request.
fn pairs(headers: &HeaderMap) -> impl Iterator<Item = (&str, &str)> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::time::Duration;

    use axum::http::{HeaderMap, header};

    use super::*;

    #[test]
    fn set_session_carries_the_planned_attributes() {
        let mut headers = HeaderMap::new();
        set_session(
            &mut headers,
            "a-token-of-forty-three-characters-aaaaaaaaaaaaa",
            Duration::from_secs(3600),
            true,
        );
        let raw = headers.get(header::SET_COOKIE).unwrap().to_str().unwrap();
        assert!(raw.starts_with("achilles_session=a-token"), "{raw}");
        assert!(raw.contains("HttpOnly"), "{raw}");
        assert!(raw.contains("SameSite=Lax"), "{raw}");
        assert!(raw.contains("Path=/"), "{raw}");
        assert!(raw.contains("Max-Age=3600"), "{raw}");
        assert!(raw.contains("Secure"), "{raw}");
        assert!(!raw.to_lowercase().contains("domain"), "host only: {raw}");
    }

    #[test]
    fn an_insecure_cookie_omits_the_secure_flag() {
        let mut headers = HeaderMap::new();
        set_session(&mut headers, "token", Duration::from_secs(60), false);
        let raw = headers.get(header::SET_COOKIE).unwrap().to_str().unwrap();
        assert!(!raw.contains("Secure"), "{raw}");
    }

    #[test]
    fn clear_session_keeps_the_attributes_and_empties_the_value() {
        let mut headers = HeaderMap::new();
        clear_session(&mut headers, true);
        let raw = headers.get(header::SET_COOKIE).unwrap().to_str().unwrap();
        assert!(raw.starts_with("achilles_session=;"), "{raw}");
        assert!(raw.contains("Max-Age=0"), "{raw}");
        assert!(raw.contains("HttpOnly") && raw.contains("Path=/"), "{raw}");
        assert!(raw.contains("Secure"), "{raw}");
    }

    #[test]
    fn session_token_reads_the_cookie_across_headers_and_pairs() {
        let mut headers = HeaderMap::new();
        headers.append(
            header::COOKIE,
            header::HeaderValue::from_static("other=1; theme=dark"),
        );
        headers.append(
            header::COOKIE,
            header::HeaderValue::from_static("achilles_session=tok_43 ; trace=1"),
        );
        assert_eq!(session_token(&headers), Some("tok_43"), "pairs are trimmed");
        assert!(is_present(&headers));
    }

    #[test]
    fn an_empty_cookie_value_is_present_but_reads_empty() {
        let mut headers = HeaderMap::new();
        headers.append(
            header::COOKIE,
            header::HeaderValue::from_static("achilles_session="),
        );
        assert_eq!(session_token(&headers), Some(""));
        assert!(is_present(&headers), "any value counts, even empty");
    }

    #[test]
    fn a_missing_cookie_reads_none() {
        let headers = HeaderMap::new();
        assert_eq!(session_token(&headers), None);
        assert!(!is_present(&headers));
    }
}
