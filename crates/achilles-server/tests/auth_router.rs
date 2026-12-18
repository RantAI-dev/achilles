#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Unit-level acceptance tests for `build_app`'s wiring: the Origin guard, the session extractors'
//! 401s, the request-body rejection and the cookie round-trip. They run against a database URL
//! where nothing listens, so every path they exercise stays off the database: malformed session
//! tokens and guard rejections never reach a query, and the JSON denial happens in the extractor.
//! The database-backed behaviours are proven by `scripts/contract.sh`.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, LogOnly};
use achilles_core::config::{DbConfig, WebConfig};
use achilles_db::Db;
use achilles_server::{AppState, AuthState, CAPABILITIES, ProbeError, ReadinessProbe, build_app};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::Value;
use tower::ServiceExt;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const CORS_ORIGIN: &str = "http://cors.allowed.test";

struct OkProbe;

impl ReadinessProbe for OkProbe {
    fn check_postgres(&self) -> Pin<Box<dyn Future<Output = Result<(), ProbeError>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }
}

/// An `AuthState` around a service whose pool points at a closed port: nothing here may query it.
fn auth_state(with_cors: bool) -> AuthState {
    let db = Db::connect_lazy(&DbConfig {
        url: "postgres://u:s3cret-pw@127.0.0.1:1/db".to_owned(),
        max_connections: 1,
        acquire_timeout: Duration::from_millis(100),
    })
    .unwrap();
    let service = Arc::new(AuthService::new(
        db.pool().clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ));
    AuthState::new(
        service,
        WebConfig {
            cors_allowed_origins: if with_cors {
                vec![CORS_ORIGIN.to_owned()]
            } else {
                Vec::new()
            },
            web_origin: WEB_ORIGIN.to_owned(),
            trusted_proxies: Vec::new(),
        },
        true,
        Duration::from_secs(3600),
    )
}

fn app(with_cors: bool) -> Router {
    build_app(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        auth_state(with_cors),
    )
}

struct Reply {
    status: StatusCode,
    headers: axum::http::HeaderMap,
    body: Value,
    set_cookie: Option<String>,
}

async fn send(app: Router, request: Request<Body>) -> Reply {
    let response = app.oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let set_cookie = headers
        .get(header::SET_COOKIE)
        .map(|value| value.to_str().unwrap().to_owned());
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    Reply {
        status,
        headers,
        body,
        set_cookie,
    }
}

fn post(path: &str) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri(path)
        .body(Body::empty())
        .unwrap()
}

fn post_json(path: &str, json: &str) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json.to_owned()))
        .unwrap()
}

fn with_headers(request: Request<Body>, headers: &[(&str, &str)]) -> Request<Body> {
    let (mut parts, body) = request.into_parts();
    for (name, value) in headers {
        parts.headers.insert(
            axum::http::HeaderName::from_bytes(name.as_bytes()).unwrap(),
            axum::http::HeaderValue::from_str(value).unwrap(),
        );
    }
    Request::from_parts(parts, body)
}

/// The standard error envelope with `code`, and a `requestId` that matches the header.
fn assert_envelope(reply: &Reply, status: StatusCode, code: &str) {
    assert_eq!(reply.status, status, "{}", reply.body);
    assert_eq!(reply.body["error"]["code"], code, "{}", reply.body);
    let request_id = reply
        .headers
        .get("x-request-id")
        .map(|value| value.to_str().unwrap())
        .unwrap_or_default();
    assert!(!request_id.is_empty(), "{}", reply.body);
    assert_eq!(
        reply.body["error"]["requestId"], request_id,
        "{}",
        reply.body
    );
}

/// The clearing `Set-Cookie` line: empty value, `Max-Age=0`, and no `Domain`.
fn assert_clearing_cookie(reply: &Reply) {
    let raw = reply.set_cookie.as_deref().expect("a Set-Cookie header");
    assert!(raw.starts_with("achilles_session=;"), "{raw}");
    assert!(raw.to_lowercase().contains("max-age=0"), "{raw}");
    assert!(raw.to_lowercase().contains("httponly"), "{raw}");
    assert!(raw.to_lowercase().contains("path=/"), "{raw}");
    assert!(!raw.to_lowercase().contains("domain="), "host only: {raw}");
}

#[tokio::test]
async fn get_requests_skip_the_origin_guard() {
    let app = app(true);
    let reply = send(
        app.clone(),
        with_headers(
            Request::builder()
                .uri("/v1/auth/me")
                .body(Body::empty())
                .unwrap(),
            &[("origin", "https://evil.test")],
        ),
    )
    .await;
    assert_envelope(&reply, StatusCode::UNAUTHORIZED, "unauthenticated");

    let reply = send(
        app,
        with_headers(
            Request::builder()
                .uri("/health")
                .body(Body::empty())
                .unwrap(),
            &[("origin", "https://evil.test")],
        ),
    )
    .await;
    assert_eq!(reply.status, StatusCode::OK);
}

#[tokio::test]
async fn a_cookie_request_with_a_missing_null_foreign_or_duplicated_origin_is_403() {
    let app = app(true);
    let cookie = [("cookie", "achilles_session=not-a-session")];
    for headers in [
        cookie.as_slice(),
        &[("cookie", "achilles_session=x"), ("origin", "null")],
        &[
            ("cookie", "achilles_session=x"),
            ("origin", "https://evil.test"),
        ],
    ] {
        let reply = send(app.clone(), with_headers(post("/v1/auth/logout"), headers)).await;
        assert_envelope(&reply, StatusCode::FORBIDDEN, "permission_denied");
    }

    // More than one Origin header is never allowed, even a pair of allowed origins.
    let (mut parts, body) = post("/v1/auth/logout").into_parts();
    parts
        .headers
        .append("cookie", "achilles_session=x".parse().unwrap());
    parts.headers.append("origin", WEB_ORIGIN.parse().unwrap());
    parts.headers.append("origin", CORS_ORIGIN.parse().unwrap());
    let reply = send(app, Request::from_parts(parts, body)).await;
    assert_envelope(&reply, StatusCode::FORBIDDEN, "permission_denied");
}

#[tokio::test]
async fn the_guard_covers_every_path_not_only_the_auth_routes() {
    let app = app(true);
    let reply = send(
        app,
        with_headers(
            post("/health"),
            &[
                ("cookie", "achilles_session=x"),
                ("origin", "https://evil.test"),
            ],
        ),
    )
    .await;
    assert_envelope(&reply, StatusCode::FORBIDDEN, "permission_denied");
}

#[tokio::test]
async fn a_cookie_request_from_an_allowed_origin_passes_and_clears_the_cookie() {
    let app = app(true);
    for origin in [WEB_ORIGIN, CORS_ORIGIN] {
        let reply = send(
            app.clone(),
            with_headers(
                post("/v1/auth/logout"),
                &[
                    ("cookie", "achilles_session=not-a-session"),
                    ("origin", origin),
                ],
            ),
        )
        .await;
        // A malformed token never reaches the database, so 204 here proves the wiring end to end.
        assert_eq!(reply.status, StatusCode::NO_CONTENT, "{origin}");
        assert_clearing_cookie(&reply);
    }
}

#[tokio::test]
async fn a_post_without_a_cookie_passes_only_without_a_foreign_origin() {
    let app = app(true);
    let reply = send(app.clone(), post("/v1/auth/logout")).await;
    assert_eq!(reply.status, StatusCode::NO_CONTENT);
    assert_clearing_cookie(&reply);

    let reply = send(
        app,
        with_headers(
            post_json("/v1/auth/login", r#"{"email":"a@b.test","password":"x"}"#),
            &[("origin", "https://evil.test")],
        ),
    )
    .await;
    assert_envelope(&reply, StatusCode::FORBIDDEN, "permission_denied");
}

#[tokio::test]
async fn me_is_401_without_a_session_or_with_a_malformed_cookie() {
    let app = app(true);
    let reply = send(
        app.clone(),
        Request::builder()
            .uri("/v1/auth/me")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_envelope(&reply, StatusCode::UNAUTHORIZED, "unauthenticated");
    assert_eq!(
        reply.headers.get(header::WWW_AUTHENTICATE).unwrap(),
        "Bearer"
    );

    let reply = send(
        app,
        with_headers(
            Request::builder()
                .uri("/v1/auth/me")
                .body(Body::empty())
                .unwrap(),
            &[("cookie", "achilles_session=not-a-session")],
        ),
    )
    .await;
    assert_envelope(&reply, StatusCode::UNAUTHORIZED, "unauthenticated");
}

#[tokio::test]
async fn a_login_body_with_an_unknown_field_is_400_invalid_request() {
    let app = app(true);
    let reply = send(
        app,
        post_json(
            "/v1/auth/login",
            r#"{"email":"a@b.test","password":"x","remember":true}"#,
        ),
    )
    .await;
    assert_envelope(&reply, StatusCode::BAD_REQUEST, "invalid_request");
    assert!(
        reply.body["error"]["errors"]
            .as_array()
            .is_none_or(Vec::is_empty),
        "the framework denial carries no field list: {}",
        reply.body
    );
}

#[tokio::test]
async fn cors_headers_follow_the_configuration() {
    let configured = app(true);
    let reply = send(
        configured.clone(),
        with_headers(
            Request::builder()
                .uri("/v1/auth/me")
                .body(Body::empty())
                .unwrap(),
            &[("origin", CORS_ORIGIN)],
        ),
    )
    .await;
    assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        reply.headers.get("access-control-allow-origin").unwrap(),
        CORS_ORIGIN
    );
    assert_eq!(
        reply
            .headers
            .get("access-control-allow-credentials")
            .unwrap(),
        "true"
    );

    // Only origins on the CORS list get CORS headers; the web origin is allowed by the guard, not
    // by CORS.
    let reply = send(
        configured.clone(),
        with_headers(
            Request::builder()
                .uri("/v1/auth/me")
                .body(Body::empty())
                .unwrap(),
            &[("origin", WEB_ORIGIN)],
        ),
    )
    .await;
    assert!(reply.headers.get("access-control-allow-origin").is_none());

    let bare = app(false);
    let reply = send(
        bare,
        with_headers(
            Request::builder()
                .uri("/v1/auth/me")
                .body(Body::empty())
                .unwrap(),
            &[("origin", CORS_ORIGIN)],
        ),
    )
    .await;
    assert!(reply.headers.get("access-control-allow-origin").is_none());
}

#[tokio::test]
async fn a_login_body_over_the_auth_limit_is_413_payload_too_large() {
    let app = app(true);
    let body = format!(
        r#"{{"email":"a@b.test","password":"{}"}}"#,
        "x".repeat(20 * 1024)
    );
    let reply = send(app, post_json("/v1/auth/login", &body)).await;
    assert_envelope(&reply, StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large");
}

#[tokio::test]
async fn a_login_email_longer_than_the_address_limit_is_401_without_a_query() {
    let app = app(true);
    let body = format!(r#"{{"email":"{}@x.test","password":"p"}}"#, "a".repeat(300));
    let reply = send(app, post_json("/v1/auth/login", &body)).await;
    assert_envelope(&reply, StatusCode::UNAUTHORIZED, "unauthenticated");
}

#[tokio::test]
async fn a_login_email_with_a_control_character_is_401_without_a_query() {
    let app = app(true);
    let reply = send(
        app,
        post_json(
            "/v1/auth/login",
            r#"{"email":"a\u0000b@x.test","password":"p"}"#,
        ),
    )
    .await;
    assert_envelope(&reply, StatusCode::UNAUTHORIZED, "unauthenticated");
}

#[tokio::test]
async fn an_accept_display_name_with_a_control_character_is_400_on_display_name() {
    let app = app(true);
    let reply = send(
        app,
        post_json(
            "/v1/auth/invites/accept",
            r#"{"token":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","password":"a long password","displayName":"Ada\u0000L."}"#,
        ),
    )
    .await;
    assert_envelope(&reply, StatusCode::BAD_REQUEST, "invalid_request");
    let fields: Vec<String> = reply.body["error"]["errors"]
        .as_array()
        .expect("field errors")
        .iter()
        .map(|error| error["field"].as_str().expect("a field").to_owned())
        .collect();
    assert_eq!(fields, vec!["/displayName".to_owned()], "{}", reply.body);
}

#[tokio::test]
async fn an_accept_token_outside_the_token_shape_is_400_on_token_without_a_query() {
    let app = app(true);
    for token in [
        "not-a-token",
        // 43 characters with a NUL inside: rejected by the token shape, not by the database.
        // The JSON escape arrives as one NUL byte inside the token string.
        &format!("{}\\u0000", "A".repeat(42)),
    ] {
        let body = format!(r#"{{"token":"{token}","password":"a long password"}}"#);
        let reply = send(app.clone(), post_json("/v1/auth/invites/accept", &body)).await;
        assert_envelope(&reply, StatusCode::BAD_REQUEST, "invalid_request");
        let fields: Vec<String> = reply.body["error"]["errors"]
            .as_array()
            .expect("field errors")
            .iter()
            .map(|error| error["field"].as_str().expect("a field").to_owned())
            .collect();
        assert_eq!(fields, vec!["/token".to_owned()], "{}", reply.body);
    }
}

#[tokio::test]
async fn capabilities_name_the_backed_modules_and_are_reexported_from_the_crate_root() {
    assert_eq!(
        CAPABILITIES,
        &[
            "admin",
            "chat",
            "contacts",
            "notifications",
            "contacts.departments",
            "contacts.groups",
            "admin.departments",
            "admin.groups",
            "admin.chats",
            "calendar.settings",
            "calendar.events",
            "calendar.recurrence",
            "calendar.rsvp",
            "calendar.notifications",
            "workspace",
            "docs.comments",
            "slides.comments",
            "docs.versions",
            "drive.versions",
            "tasks",
            "approvals",
        ]
    );
}

#[tokio::test]
async fn each_planned_auth_path_is_mounted() {
    let app = app(true);
    for path in [
        "/v1/auth/login",
        "/v1/auth/logout",
        "/v1/auth/invites/accept",
        "/v1/auth/password-resets/confirm",
    ] {
        let reply = send(app.clone(), post_json(path, r#"{"nope":true}"#)).await;
        let code = reply.body["error"]["code"].as_str().unwrap_or_default();
        assert_ne!(
            code, "not_found",
            "{path} fell through to the 404 fallback: {}",
            reply.body
        );
    }
    let reply = send(
        app,
        Request::builder()
            .uri("/v1/auth/me")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_envelope(&reply, StatusCode::UNAUTHORIZED, "unauthenticated");
}
