//! Cross-site protection and the client IP: the CORS layer, the Origin guard and
//! `X-Forwarded-For` resolution (plan: "Origin guard", "CORS", "Client IP").

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use achilles_auth::ClientInfo;
use achilles_core::config::{IpCidr, WebConfig};
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use axum::extract::{ConnectInfo, FromRef, FromRequestParts, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::auth::AuthState;
use crate::auth::cookie;

const X_FORWARDED_FOR: HeaderName = HeaderName::from_static("x-forwarded-for");

/// The preflight result cache lifetime.
const CORS_MAX_AGE: Duration = Duration::from_secs(600);

/// The `Origin` header value of one request, as the guard sees it.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum OriginHeader {
    /// No `Origin` header.
    Absent,
    /// More than one `Origin` header. The plan counts this as disallowed, whichever side of the
    /// cookie rule the request falls on.
    Multiple,
    /// Exactly one `Origin` header, ASCII-lowercased for comparison.
    Value(String),
}

/// Builds the credentialed CORS layer for the configured origins. `None` when none are configured:
/// a same-origin-only deployment answers browsers without CORS headers at all.
pub(crate) fn cors_layer(web: &WebConfig) -> Option<CorsLayer> {
    if web.cors_allowed_origins.is_empty() {
        return None;
    }
    let origins: Vec<HeaderValue> = web
        .cors_allowed_origins
        .iter()
        .filter_map(|origin| origin.parse().ok())
        .collect();
    // Config validation already guarantees each entry parses as a header value; this guard keeps a
    // degenerate list from silently deciding the deployment meant something else.
    if origins.len() != web.cors_allowed_origins.len() {
        return None;
    }
    Some(
        CorsLayer::new()
            .allow_origin(AllowOrigin::list(origins))
            .allow_credentials(true)
            .allow_methods([
                Method::GET,
                Method::POST,
                Method::PUT,
                Method::PATCH,
                Method::DELETE,
            ])
            .allow_headers([
                header::CONTENT_TYPE,
                HeaderName::from_static("idempotency-key"),
                HeaderName::from_static("x-request-id"),
            ])
            .expose_headers([
                HeaderName::from_static("x-request-id"),
                header::RETRY_AFTER,
                HeaderName::from_static("achilles-crdt-generation"),
            ])
            .max_age(CORS_MAX_AGE),
    )
}

/// Rejects state-changing requests whose `Origin` is not allowed. Reads and preflights
/// (`GET`, `HEAD`, `OPTIONS`) are never checked, so cross-site reads stay harmless and CORS
/// preflights reach the CORS layer's answer.
pub(crate) async fn origin_guard(
    State(auth): State<AuthState>,
    request: axum::extract::Request,
    next: Next,
) -> Response {
    if !matches!(
        *request.method(),
        Method::GET | Method::HEAD | Method::OPTIONS
    ) {
        let origin = origin_header(request.headers());
        let has_session_cookie = cookie::is_present(request.headers());
        if !allows(
            &origin,
            has_session_cookie,
            &auth.web.web_origin,
            &auth.web.cors_allowed_origins,
        ) {
            return ApiError::new(ErrorCode::PermissionDenied)
                .with_message("The request origin is not allowed.")
                .into_response();
        }
    }
    next.run(request).await
}

/// Reads the request's `Origin` into the guard's three cases.
pub(crate) fn origin_header(headers: &HeaderMap) -> OriginHeader {
    let mut values = headers.get_all(header::ORIGIN).iter();
    let Some(first) = values.next() else {
        return OriginHeader::Absent;
    };
    if values.next().is_some() {
        return OriginHeader::Multiple;
    }
    match first.to_str() {
        Ok(value) => OriginHeader::Value(value.to_ascii_lowercase()),
        // An origin is visible ASCII; a value we cannot read is never allowed.
        Err(_) => OriginHeader::Value(String::new()),
    }
}

/// The Origin guard's decision (plan: "Origin guard"). `web_origin` is always allowed; a session
/// cookie turns a missing `Origin` into a rejection, because a same-site browser always sends one
/// on a state-changing request.
fn allows(
    origin: &OriginHeader,
    has_session_cookie: bool,
    web_origin: &str,
    cors_origins: &[String],
) -> bool {
    let allowed = |value: &str| {
        value == web_origin || cors_origins.iter().any(|candidate| candidate == value)
    };
    match origin {
        OriginHeader::Absent => !has_session_cookie,
        OriginHeader::Multiple => false,
        OriginHeader::Value(value) => value != "null" && allowed(value),
    }
}

/// The resolved client identity of one request: the IP for the rate limiter and session rows, and
/// the user agent for the session record.
pub struct Client(pub ClientInfo);

impl<S> FromRequestParts<S> for Client
where
    AuthState: FromRef<S>,
    S: Send + Sync,
{
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let auth = AuthState::from_ref(state);
        let peer = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|info| info.0);
        let forwarded = forwarded_for(&parts.headers);
        let ip = client_ip(peer, &auth.web.trusted_proxies, forwarded.as_deref());
        let user_agent = parts
            .headers
            .get(header::USER_AGENT)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        Ok(Self(ClientInfo { ip, user_agent }))
    }
}

/// Decodes a `application/x-www-form-urlencoded` query component lossily (`+` -> space, `%XX` -> byte).
pub(crate) fn percent_decode_lossy(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes.get(i).copied() {
            Some(b'+') => {
                out.push(b' ');
                i += 1;
            }
            Some(b'%') => {
                if let (Some(h1), Some(h2)) = (
                    bytes.get(i + 1).and_then(|b| hex_val(*b)),
                    bytes.get(i + 2).and_then(|b| hex_val(*b)),
                ) {
                    out.push((h1 << 4) | h2);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            Some(b) => {
                out.push(b);
                i += 1;
            }
            None => break,
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

const fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Every `X-Forwarded-For` header value of the request joined with commas, as the walk in
/// `client_ip` expects. `None` when the request carries no value.
fn forwarded_for(headers: &HeaderMap) -> Option<String> {
    let joined: String = headers
        .get_all(X_FORWARDED_FOR)
        .iter()
        // Never drop a header with a non-ASCII byte: the proxy may have appended the real client
        // to it, and dropping it would let an earlier, spoofed header win. The lossy conversion
        // keeps the commas and turns the bad entry into a non-IP, which stops the walk.
        .map(|value| String::from_utf8_lossy(value.as_bytes()))
        .collect::<Vec<_>>()
        .join(",");
    (!joined.is_empty()).then_some(joined)
}

/// Resolves the client IP of one request: the TCP peer, unless the peer is a trusted proxy, in
/// which case `X-Forwarded-For` decides (plan: "Client IP").
///
/// `forwarded_for` is every `X-Forwarded-For` header value joined with commas. Walking the entries
/// right to left, trusted entries are skipped and the first untrusted entry wins; an entry that is
/// not an IP stops the walk and the peer is used; when every entry is trusted the left-most entry
/// wins. Without `ConnectInfo` the peer is `127.0.0.1`, as in the router unit tests.
#[must_use]
pub fn client_ip(
    peer: Option<SocketAddr>,
    trusted_proxies: &[IpCidr],
    forwarded_for: Option<&str>,
) -> IpAddr {
    let peer_ip = peer.map_or_else(
        || IpAddr::V4(Ipv4Addr::LOCALHOST),
        // An IPv4 client on a dual-stack socket arrives as ::ffff:a.b.c.d; its bucket is the
        // plain IPv4 address.
        |addr| addr.ip().to_canonical(),
    );
    let peer_trusted = trusted_proxies.iter().any(|cidr| cidr.contains(peer_ip));
    if !peer_trusted {
        return peer_ip;
    }
    let Some(forwarded) = forwarded_for else {
        return peer_ip;
    };
    let mut left_most = None;
    for entry in forwarded.split(',').map(str::trim).rev() {
        let Ok(ip) = entry.parse::<IpAddr>() else {
            // The chain is broken: a proxy passed something that is not an address, so the
            // remaining entries cannot be trusted either. The peer is the honest answer.
            return peer_ip;
        };
        let ip = ip.to_canonical();
        if trusted_proxies.iter().any(|cidr| cidr.contains(ip)) {
            left_most = Some(ip);
            continue;
        }
        return ip;
    }
    left_most.unwrap_or(peer_ip)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::net::SocketAddr;

    use axum::http::{HeaderMap, HeaderValue};

    use super::*;

    const WEB: &str = "http://web.allowed.test";
    const CORS: &str = "http://cors.allowed.test";

    fn cors_origins() -> Vec<String> {
        vec![CORS.to_owned()]
    }

    fn decide(origin: Option<&str>, cookie: bool) -> bool {
        let origin = origin.map_or(OriginHeader::Absent, |value| {
            OriginHeader::Value(value.to_ascii_lowercase())
        });
        allows(&origin, cookie, WEB, &cors_origins())
    }

    #[tokio::test]
    async fn cors_exposes_the_crdt_generation_header_to_an_allowed_origin() {
        use tower::ServiceExt;

        let cors = cors_layer(&WebConfig {
            cors_allowed_origins: vec![CORS.to_owned()],
            web_origin: WEB.to_owned(),
            trusted_proxies: Vec::new(),
        })
        .expect("a configured CORS origin builds the layer");
        let app = axum::Router::new()
            .route("/", axum::routing::get(|| async { "ok" }))
            .layer(cors);
        let response = app
            .oneshot(
                axum::http::Request::builder()
                    .uri("/")
                    .header(header::ORIGIN, CORS)
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        let exposed = response
            .headers()
            .get("access-control-expose-headers")
            .expect("the CORS layer exposes headers to an allowed origin")
            .to_str()
            .unwrap();
        assert!(
            exposed
                .to_ascii_lowercase()
                .contains("achilles-crdt-generation"),
            "a CORS client must read the generation header, got: {exposed}"
        );
    }

    #[test]
    fn a_cookie_request_needs_a_present_and_allowed_origin() {
        assert!(!decide(None, true), "missing Origin with a cookie");
        assert!(!decide(Some("null"), true), "Origin null with a cookie");
        assert!(!decide(Some("https://evil.test"), true), "foreign Origin");
        assert!(decide(Some(WEB), true), "the web origin");
        assert!(decide(Some(CORS), true), "a configured CORS origin");
        assert!(
            decide(Some("HTTP://Web.Allowed.Test"), true),
            "the comparison is ASCII-lowercased"
        );
    }

    #[test]
    fn without_a_cookie_only_a_foreign_or_null_origin_rejects() {
        assert!(
            decide(None, false),
            "no Origin passes for non-browser clients"
        );
        assert!(!decide(Some("null"), false), "login CSRF through null");
        assert!(!decide(Some("https://evil.test"), false));
        assert!(decide(Some(WEB), false));
    }

    #[test]
    fn more_than_one_origin_header_is_always_disallowed() {
        let mut headers = HeaderMap::new();
        headers.append(header::ORIGIN, HeaderValue::from_static(WEB));
        headers.append(header::ORIGIN, HeaderValue::from_static(CORS));
        assert_eq!(origin_header(&headers), OriginHeader::Multiple);
        assert!(!allows(
            &origin_header(&headers),
            true,
            WEB,
            &cors_origins()
        ));
        assert!(!allows(
            &origin_header(&headers),
            false,
            WEB,
            &cors_origins()
        ));
    }

    #[test]
    fn an_absent_origin_header_reads_absent_and_a_single_origin_reads_its_value() {
        assert_eq!(origin_header(&HeaderMap::new()), OriginHeader::Absent);
        let mut headers = HeaderMap::new();
        headers.append(header::ORIGIN, HeaderValue::from_static("HTTP://A.Test"));
        assert_eq!(
            origin_header(&headers),
            OriginHeader::Value("http://a.test".to_owned())
        );
    }

    fn peer(port: u16) -> Option<SocketAddr> {
        Some(SocketAddr::from(([127, 0, 0, 1], port)))
    }

    fn proxies() -> Vec<IpCidr> {
        let cidr = |text: &str| {
            let (addr, prefix) = text.split_once('/').unwrap();
            IpCidr {
                addr: addr.parse().unwrap(),
                prefix_len: prefix.parse().unwrap(),
            }
        };
        vec![cidr("127.0.0.1/32"), cidr("::1/128"), cidr("10.0.0.0/8")]
    }

    #[test]
    fn the_peer_is_used_when_no_proxy_is_trusted_or_none_is_configured() {
        let untrusted = SocketAddr::from(([203, 0, 113, 7], 5000));
        assert_eq!(
            client_ip(Some(untrusted), &proxies(), Some("1.2.3.4")),
            "203.0.113.7".parse::<IpAddr>().unwrap(),
            "an untrusted peer keeps its own address"
        );
        assert_eq!(
            client_ip(peer(8080), &[], Some("1.2.3.4")),
            "127.0.0.1".parse::<IpAddr>().unwrap(),
            "an empty trusted list never reads the header"
        );
    }

    #[test]
    fn a_missing_peer_address_is_loopback() {
        assert_eq!(
            client_ip(None, &[], None),
            "127.0.0.1".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn the_first_untrusted_forwarded_entry_from_the_right_wins() {
        assert_eq!(
            client_ip(peer(1), &proxies(), Some("198.51.100.9, 10.1.2.3")),
            "198.51.100.9".parse::<IpAddr>().unwrap(),
            "trusted entries are skipped"
        );
        assert_eq!(
            client_ip(peer(1), &proxies(), Some("198.51.100.9, 198.51.100.8")),
            "198.51.100.8".parse::<IpAddr>().unwrap(),
            "the right-most untrusted entry wins"
        );
    }

    #[test]
    fn several_forwarded_headers_behave_as_one_comma_joined_value() {
        let mut headers = HeaderMap::new();
        headers.append(X_FORWARDED_FOR, HeaderValue::from_static("10.0.0.5"));
        headers.append(X_FORWARDED_FOR, HeaderValue::from_static("198.51.100.1"));
        assert_eq!(
            forwarded_for(&headers).as_deref(),
            Some("10.0.0.5,198.51.100.1")
        );
        assert_eq!(
            client_ip(peer(1), &proxies(), forwarded_for(&headers).as_deref()),
            "198.51.100.1".parse::<IpAddr>().unwrap()
        );
        assert_eq!(forwarded_for(&HeaderMap::new()), None);
    }

    #[test]
    fn an_entry_that_is_not_an_ip_stops_the_walk_at_the_peer() {
        assert_eq!(
            client_ip(peer(1), &proxies(), Some("not-an-address")),
            "127.0.0.1".parse::<IpAddr>().unwrap()
        );
        assert_eq!(
            client_ip(peer(1), &proxies(), Some("198.51.100.9, not-an-address")),
            "127.0.0.1".parse::<IpAddr>().unwrap(),
            "the walk stops at the first bad entry from the right"
        );
        assert_eq!(
            client_ip(peer(1), &proxies(), Some("not-an-address, 198.51.100.9")),
            "198.51.100.9".parse::<IpAddr>().unwrap(),
            "a bad entry left of a good one never matters"
        );
    }

    #[test]
    fn a_header_with_a_non_ascii_byte_stops_the_walk_at_the_peer() {
        // A proxy appends the real client to the last header. If that header were dropped for its
        // obs-text byte, the spoofed entry in the earlier header would win.
        let mut headers = HeaderMap::new();
        headers.append(X_FORWARDED_FOR, HeaderValue::from_static("203.0.113.66"));
        headers.append(
            X_FORWARDED_FOR,
            HeaderValue::from_bytes(b"\x80, 198.51.100.7, 10.0.0.1").unwrap(),
        );
        assert_eq!(
            client_ip(peer(1), &proxies(), forwarded_for(&headers).as_deref()),
            "198.51.100.7".parse::<IpAddr>().unwrap(),
            "valid entries right of the bad byte still count"
        );
        let mut headers = HeaderMap::new();
        headers.append(X_FORWARDED_FOR, HeaderValue::from_static("203.0.113.66"));
        headers.append(
            X_FORWARDED_FOR,
            HeaderValue::from_bytes(b"198.51.100.7\x80, 10.0.0.1").unwrap(),
        );
        assert_eq!(
            client_ip(peer(1), &proxies(), forwarded_for(&headers).as_deref()),
            "127.0.0.1".parse::<IpAddr>().unwrap(),
            "the bad entry stops the walk; the spoofed earlier header never wins"
        );
    }

    #[test]
    fn when_every_entry_is_trusted_the_left_most_wins() {
        assert_eq!(
            client_ip(peer(1), &proxies(), Some("10.0.0.2, 10.0.0.1")),
            "10.0.0.2".parse::<IpAddr>().unwrap()
        );
        assert_eq!(
            client_ip(peer(1), &proxies(), Some("::1, 10.0.0.1")),
            "::1".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn an_ipv4_mapped_peer_and_forwarded_entry_behave_as_plain_ipv4() {
        // On a dual-stack socket (ACHILLES_HOST=::) an IPv4 client arrives as
        // ::ffff:127.0.0.1, and must be trusted like 127.0.0.1 itself.
        let mapped_peer = SocketAddr::new("::ffff:127.0.0.1".parse().unwrap(), 1);
        assert_eq!(
            client_ip(Some(mapped_peer), &proxies(), Some("198.51.100.9")),
            "198.51.100.9".parse::<IpAddr>().unwrap(),
            "a mapped loopback peer is the trusted proxy"
        );
        // A mapped entry in X-Forwarded-For names the same client as its IPv4 form.
        assert_eq!(
            client_ip(peer(1), &proxies(), Some("::ffff:198.51.100.9")),
            "198.51.100.9".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn no_forwarded_header_leaves_the_trusted_peer_in_place() {
        assert_eq!(
            client_ip(peer(1), &proxies(), None),
            "127.0.0.1".parse::<IpAddr>().unwrap()
        );
    }
}
