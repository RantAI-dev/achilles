//! One signed request to the API server.
//!
//! The client is the one our API server calls LiveKit with: hyper and rustls with the roots of
//! the web. It follows no redirect. The signed event would go to an address nobody configured.

use std::sync::Arc;
use std::time::Duration;

use achilles_media_token::{Grants, Key, Validity};
use axum::http::uri::Scheme;
use axum::http::{HeaderValue, Method, Request, Uri, header};
use base64ct::{Base64, Encoding};
use bytes::Bytes;
use http_body_util::Full;
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use sha2_011::{Digest, Sha256};

use super::deliver::Answer;

const CONTENT_TYPE: &str = "application/webhook+json";

/// How long the signature of one try is valid. A try takes ten seconds at most, and the rest is
/// for clocks that differ.
const SIGNED_FOR_SECS: i64 = 60;

#[derive(Clone)]
pub(super) struct Target {
    client: Client<HttpsConnector<HttpConnector>, Full<Bytes>>,
    url: Uri,
    key: Key,
}

impl Target {
    pub(super) fn new(url: &str, key: Key) -> Option<Self> {
        let url: Uri = url.parse().ok()?;
        let known = [&Scheme::HTTP, &Scheme::HTTPS];
        let scheme = url.scheme().filter(|scheme| known.contains(scheme));
        let authority = url
            .authority()
            .filter(|authority| !authority.host().is_empty() && !authority.as_str().contains('@'));
        scheme.and(authority)?;

        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let tls = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .ok()?
            .with_root_certificates(roots)
            .with_no_client_auth();
        let connector = HttpsConnectorBuilder::new()
            .with_tls_config(tls)
            .https_or_http()
            .enable_http1()
            .build();
        Some(Self {
            client: Client::builder(TokioExecutor::new()).build(connector),
            url,
            key,
        })
    }

    /// Sends an event, signed at the time `now`.
    pub(super) async fn send(&self, body: Bytes, now: i64) -> Answer {
        let Some(request) = self.request(body, now) else {
            return Answer::Nothing;
        };
        // Why it failed can hold the address, so it is not passed on.
        let Ok(response) = self.client.request(request).await else {
            return Answer::Nothing;
        };
        let after = response.headers().get(header::RETRY_AFTER);
        let after = after.and_then(|after| after.to_str().ok()?.trim().parse().ok());
        Answer::Status(response.status().as_u16(), after.map(Duration::from_secs))
    }

    /// As LiveKit does it, the token stands alone in the header.
    fn request(&self, body: Bytes, now: i64) -> Option<Request<Full<Bytes>>> {
        let grants = Grants {
            sha256: Base64::encode_string(&Sha256::digest(&body)),
            ..Default::default()
        };
        let validity = Validity {
            not_before: now,
            expires_at: now.saturating_add(SIGNED_FOR_SECS),
        };
        let token = self.key.sign(grants, validity).ok()?;
        let mut token = HeaderValue::from_str(&token).ok()?;
        token.set_sensitive(true);
        Request::builder()
            .method(Method::POST)
            .uri(self.url.clone())
            .header(header::CONTENT_TYPE, CONTENT_TYPE)
            .header(header::AUTHORIZATION, token)
            .body(Full::new(body))
            .ok()
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "tests")]

    use achilles_media_token::Keys;

    use super::*;

    const NOW: i64 = 1_766_570_400;

    fn key() -> Key {
        Key::new("design-key", "a-test-secret-with-more-than-32-bytes").unwrap()
    }

    #[test]
    fn only_a_whole_web_address_without_a_password_is_taken() {
        for url in [
            "http://127.0.0.1:8080/internal/webhooks/livekit",
            "https://api.example.com/internal/webhooks/livekit",
        ] {
            assert!(Target::new(url, key()).is_some(), "{url}");
        }
        for url in [
            "",
            "/internal/webhooks/livekit",
            "api.example.com",
            "ftp://api.example.com/",
            "http://",
            "http://maya:secret@api.example.com/",
        ] {
            assert!(Target::new(url, key()).is_none(), "{url}");
        }
    }

    #[test]
    fn a_request_is_signed_over_its_body_for_a_minute() {
        let target = Target::new("http://127.0.0.1:8080/hook", key()).unwrap();
        // The digest of "abc" from FIPS 180-2, in base64 with its padding.
        let request = target.request(Bytes::from_static(b"abc"), NOW).unwrap();
        assert_eq!(request.method(), Method::POST);
        assert_eq!(request.uri().path(), "/hook");
        let headers = request.headers();
        assert_eq!(headers[header::CONTENT_TYPE], CONTENT_TYPE);
        let token = headers[header::AUTHORIZATION].to_str().unwrap();
        let keys = Keys::from(key());
        let verified = keys.verify(token, NOW).unwrap();
        let digest = "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=";
        assert_eq!(verified.grants.sha256, digest);
        assert!(verified.grants.video.is_none(), "it opens nothing");
        assert_eq!(verified.validity.expires_at, NOW + 60);
    }
}
