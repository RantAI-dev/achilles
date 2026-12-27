//! HTTP handlers for `POST /v1/ws-ticket` and `GET /v1/ws`.

use std::fmt;
use std::net::IpAddr;
use std::sync::Arc;

use achilles_auth::SessionContext;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use achilles_core::time::format_ts;
use achilles_realtime::gateway::{AdmitError, Gateway, SocketContext};
use achilles_realtime::registry::Admission;
use achilles_realtime::ticket::{TicketError, TicketScope, TicketStore};
use axum::Json;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::{Extension, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use tracing::Instrument;

use crate::auth::Session;
use crate::middleware::ErrorEnvelope;
use crate::web_guard::{self, Client, OriginHeader};
use crate::ws::WsState;
use crate::ws::transport::AxumTransport;

/// Maximum WebSocket frame and message size enforced at the transport library layer (64 KiB).
pub(crate) const MAX_WS_BYTES: usize = 64 * 1024;

/// Seconds to ask callers to wait when ticket capacity is exhausted or the gateway is busy/stopping.
const RETRY_AFTER_SECONDS: u64 = 5;

/// One-time WebSocket authentication ticket returned by `POST /v1/ws-ticket`.
#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WsTicketResponse {
    pub ticket: String,
    pub expires_at: String,
}

impl fmt::Debug for WsTicketResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WsTicketResponse")
            .field("ticket", &"<redacted>")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// Issues a single-use, 30-second WebSocket authentication ticket bound to the caller's session and
/// `Origin`.
#[utoipa::path(
    post,
    path = "/v1/ws-ticket",
    responses(
        (
            status = 201,
            description = "One-time WebSocket authentication ticket",
            body = WsTicketResponse,
            headers(("Cache-Control" = String, description = "no-store"))
        ),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin is not allowed", body = ErrorEnvelope),
        (
            status = 503,
            description = "WebSocket ticket store is full",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn issue_ticket(
    State(ws): State<WsState>,
    session: Session,
    headers: HeaderMap,
) -> Response {
    let origin = match ticket_origin(&headers) {
        Ok(origin) => origin,
        Err(response) => return response,
    };
    issue_ticket_response(&ws.tickets, session.ctx, &origin, TicketScope::Gateway)
}

/// The ticket routes' Origin rule: exactly one Origin header, present and not `null`.
/// Shared by `/v1/ws-ticket` and the document ticket route, so neither can drift.
pub(crate) fn ticket_origin(headers: &HeaderMap) -> Result<String, Response> {
    let OriginHeader::Value(origin) = web_guard::origin_header(headers) else {
        return Err(ApiError::new(ErrorCode::PermissionDenied)
            .with_message("The request origin is not allowed.")
            .into_response());
    };
    if origin == "null" {
        return Err(ApiError::new(ErrorCode::PermissionDenied)
            .with_message("The request origin is not allowed.")
            .into_response());
    }
    Ok(origin)
}

/// Issues one scoped ticket and answers by the ticket routes' shared rules: `201` with the
/// ticket body, `503` when the store is full.
pub(crate) fn issue_ticket_response(
    tickets: &TicketStore,
    session: SessionContext,
    origin: &str,
    scope: TicketScope,
) -> Response {
    let ticket = achilles_auth::new_token();
    match tickets.issue_scoped(&ticket, session, origin, scope) {
        Ok(expires_at) => (
            StatusCode::CREATED,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(WsTicketResponse {
                ticket,
                expires_at: format_ts(expires_at),
            }),
        )
            .into_response(),
        Err(TicketError::Full) => ApiError::new(ErrorCode::Unavailable)
            .with_retry_after(RETRY_AFTER_SECONDS)
            .with_cause("websocket ticket store full")
            .into_response(),
        Err(TicketError::Invalid) => ApiError::new(ErrorCode::Internal)
            .with_cause("unexpected invalid ticket error on issue")
            .into_response(),
    }
}

/// Upgrades a request to the WebSocket protocol after checking forbidden query parameters,
/// `Origin`, upgrade headers, and gateway admission limits in order (behaviours 8 to 11).
pub(crate) async fn ws_upgrade(
    State(ws): State<WsState>,
    Client(client): Client,
    uri: Uri,
    headers: HeaderMap,
    request_id: Option<Extension<RequestId>>,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let admitted = match admit_upgrade(
        &ws.gateway,
        &ws.allowed_origins,
        client.ip,
        &uri,
        &headers,
        upgrade,
    ) {
        Ok(admitted) => admitted,
        Err(response) => return response,
    };
    let AdmittedUpgrade {
        origin,
        admission,
        upgrade,
    } = admitted;

    let req_id = request_id.map_or_else(
        || RequestId::from_header(None).as_str().to_owned(),
        |Extension(id)| id.as_str().to_owned(),
    );
    let gateway = Arc::clone(&ws.gateway);

    upgrade
        .max_message_size(MAX_WS_BYTES)
        .max_frame_size(MAX_WS_BYTES)
        .on_upgrade(move |socket| {
            let span = tracing::info_span!("ws", request_id = %req_id);
            let ctx = SocketContext {
                ip: client.ip,
                origin,
                request_id: req_id,
            };
            gateway
                .run(admission, AxumTransport::new(socket), ctx)
                .instrument(span)
        })
}

/// An upgrade that passed every pre-upgrade check: its Origin, its admission slot and the
/// upgrade itself, ready for the caller to run its socket.
pub(crate) struct AdmittedUpgrade {
    pub(crate) origin: String,
    pub(crate) admission: Admission,
    pub(crate) upgrade: WebSocketUpgrade,
}

/// The checks both socket routes run before upgrading, in order: forbidden query
/// parameters, Origin, upgrade headers, then gateway admission. Shared so the document
/// socket cannot drift from the gateway socket's refusals.
pub(crate) fn admit_upgrade(
    gateway: &Arc<Gateway>,
    allowed_origins: &[String],
    client_ip: IpAddr,
    uri: &Uri,
    headers: &HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Result<AdmittedUpgrade, Response> {
    if let Some(err) = check_forbidden_query_params(uri) {
        return Err(err.into_response());
    }

    let origin = match web_guard::origin_header(headers) {
        OriginHeader::Value(origin)
            if origin != "null" && allowed_origins.iter().any(|allowed| allowed == &origin) =>
        {
            origin
        }
        _ => {
            return Err(ApiError::new(ErrorCode::PermissionDenied)
                .with_message("The request origin is not allowed.")
                .into_response());
        }
    };

    let upgrade = match upgrade {
        Ok(upgrade) => upgrade,
        Err(err) => {
            return Err(ApiError::new(ErrorCode::InvalidRequest)
                .with_message("Expected a WebSocket upgrade request.")
                .with_cause(err)
                .into_response());
        }
    };

    let admission = match gateway.admit(client_ip) {
        Ok(admission) => admission,
        Err(AdmitError::Busy) => {
            return Err(ApiError::new(ErrorCode::RateLimited)
                .with_retry_after(RETRY_AFTER_SECONDS)
                .into_response());
        }
        Err(AdmitError::ShuttingDown) => {
            return Err(ApiError::new(ErrorCode::Unavailable)
                .with_retry_after(RETRY_AFTER_SECONDS)
                .with_cause("websocket gateway shutting down")
                .into_response());
        }
    };

    Ok(AdmittedUpgrade {
        origin,
        admission,
        upgrade,
    })
}

fn check_forbidden_query_params(uri: &Uri) -> Option<ApiError> {
    let query = uri.query()?;
    let mut errors = Vec::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let raw_name = pair.split_once('=').map_or(pair, |(name, _)| name);
        let name = web_guard::percent_decode_lossy(raw_name);
        if matches!(name.as_str(), "ticket" | "token") {
            errors.push(FieldError {
                field: name,
                code: "unsupported".to_owned(),
                message: "Send the ticket in the auth frame, not in the URL.".to_owned(),
            });
        }
    }
    if errors.is_empty() {
        None
    } else {
        Some(
            ApiError::invalid(errors)
                .with_message("Do not pass tickets or tokens in the query string."),
        )
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::collections::HashSet;
    use std::future::Future;
    use std::pin::Pin;
    use std::time::Duration;

    use achilles_auth::{AuthService, AuthSettings, LogOnly, SessionContext};
    use achilles_core::config::{DbConfig, IpCidr, WebConfig};
    use achilles_db::Db;
    use achilles_realtime::BoxFuture;
    use achilles_realtime::bus::BroadcastBus;
    use achilles_realtime::clock::SystemClock;
    use achilles_realtime::gateway::{
        Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError,
        VisibilityError,
    };
    use achilles_realtime::ticket::TicketSettings;
    use axum::Router;
    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use http_body_util::BodyExt;
    use serde_json::Value;
    use tower::ServiceExt;
    use uuid::Uuid;

    use super::*;
    use crate::auth::AuthState;
    use crate::org::OrgState;
    use crate::ready::{AppState, ProbeError, ReadinessProbe};
    use crate::router::build_app_with_realtime;

    const WEB_ORIGIN: &str = "http://web.allowed.test";
    const WS_ORIGIN: &str = "http://ws.allowed.test";

    struct OkProbe;

    impl ReadinessProbe for OkProbe {
        fn check_postgres(
            &self,
        ) -> Pin<Box<dyn Future<Output = Result<(), ProbeError>> + Send + '_>> {
            Box::pin(async { Ok(()) })
        }
    }

    struct InactiveSessions;
    impl SessionCheck for InactiveSessions {
        fn session_by_id(
            &self,
            _session_id: Uuid,
        ) -> BoxFuture<'_, Result<SessionContext, SessionCheckError>> {
            Box::pin(async { Err(SessionCheckError::Inactive) })
        }
    }

    struct EmptyVisibility;
    impl PresenceVisibility for EmptyVisibility {
        fn visible<'a>(
            &'a self,
            _viewer: &'a SessionContext,
            _targets: &'a [Uuid],
        ) -> BoxFuture<'a, Result<HashSet<Uuid>, VisibilityError>> {
            Box::pin(async { Ok(HashSet::new()) })
        }
    }

    fn test_app_with_settings(
        settings: GatewaySettings,
        trusted_proxies: Vec<IpCidr>,
    ) -> (Router, Arc<Gateway>) {
        let db = Db::connect_lazy(&DbConfig {
            url: "postgres://u:p@127.0.0.1:1/db".to_owned(),
            max_connections: 1,
            acquire_timeout: Duration::from_millis(100),
        })
        .unwrap();
        let auth_svc = Arc::new(AuthService::new(
            db.pool().clone(),
            Arc::new(LogOnly),
            AuthSettings {
                web_origin: WEB_ORIGIN.to_owned(),
                session_ttl: Duration::from_secs(3600),
                session_idle_timeout: Duration::from_secs(1800),
            },
        ));
        let tickets = Arc::new(achilles_realtime::ticket::TicketStore::new(
            Arc::new(SystemClock),
            TicketSettings::default(),
        ));
        let gateway = Gateway::new(
            settings,
            Arc::clone(&tickets),
            Arc::new(InactiveSessions),
            Arc::new(EmptyVisibility),
            Arc::new(BroadcastBus::new(16)),
        );
        let auth = AuthState::new(
            auth_svc,
            WebConfig {
                cors_allowed_origins: Vec::new(),
                web_origin: WEB_ORIGIN.to_owned(),
                trusted_proxies,
            },
            true,
            Duration::from_secs(3600),
        )
        .with_gateway(Arc::clone(&gateway));
        let perm = Arc::new(achilles_perm::PgPermissionService::new(db.pool().clone()));
        let org =
            OrgState::new(auth.clone(), db.pool().clone(), perm).with_gateway(Arc::clone(&gateway));
        let ws = WsState::new(
            auth,
            Arc::clone(&gateway),
            tickets,
            vec![WEB_ORIGIN.to_owned(), WS_ORIGIN.to_owned()],
        );
        let app = build_app_with_realtime(
            AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
            org,
            None,
            ws,
        );
        (app, gateway)
    }

    fn ws_upgrade_request(uri: &str, origins: &[&str]) -> Request<Body> {
        let mut builder = Request::builder()
            .method("GET")
            .uri(uri)
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "websocket")
            .header(header::SEC_WEBSOCKET_VERSION, "13")
            .header(header::SEC_WEBSOCKET_KEY, "dGhlIHNhbXBsZSBub25jZQ==");
        for origin in origins {
            builder = builder.header(header::ORIGIN, *origin);
        }
        builder.body(Body::empty()).unwrap()
    }

    async fn read_json(res: axum::response::Response) -> (StatusCode, HeaderMap, Value) {
        let status = res.status();
        let headers = res.headers().clone();
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let json = serde_json::from_slice(&bytes).unwrap();
        (status, headers, json)
    }

    #[test]
    fn forbidden_query_param_decoding_catches_percent_encoded_names() {
        for bad in [
            "/v1/ws?ticket=abc",
            "/v1/ws?token=abc",
            "/v1/ws?a=1&ticket=",
            "/v1/ws?ticket",
            "/v1/ws?%74icket=abc",
            "/v1/ws?tick%65t=abc",
            "/v1/ws?%74oken=abc",
            "/v1/ws?tok%65n",
        ] {
            let uri: Uri = bad.parse().unwrap();
            let err = check_forbidden_query_params(&uri).expect(bad);
            assert_eq!(err.code(), ErrorCode::InvalidRequest, "{bad}");
            assert!(!err.field_errors().is_empty(), "{bad}");
        }

        let both: Uri = "/v1/ws?ticket=1&%74oken=2".parse().unwrap();
        let err = check_forbidden_query_params(&both).unwrap();
        assert_eq!(err.field_errors().len(), 2);
        assert_eq!(err.field_errors()[0].field, "ticket");
        assert_eq!(err.field_errors()[1].field, "token");

        for ok in [
            "/v1/ws",
            "/v1/ws?",
            "/v1/ws?a=ticket&b=token",
            "/v1/ws?+ticket=1",
            "/v1/ws?%ZZticket=1",
            "/v1/ws?%FFticket=1",
            "/v1/ws?Ticket=1",
        ] {
            let uri: Uri = ok.parse().unwrap();
            assert!(check_forbidden_query_params(&uri).is_none(), "{ok}");
        }
    }

    #[tokio::test]
    async fn upgrade_checks_query_before_origin_and_upgrade_headers() {
        let (app, _) = test_app_with_settings(GatewaySettings::default(), Vec::new());

        // Behaviour 8 runs before behaviour 9 (missing Origin) and 10 (not an upgrade).
        for uri in [
            "/v1/ws?ticket=abc",
            "/v1/ws?%74oken=abc",
            "/v1/ws?a=1&tick%65t=",
        ] {
            let res = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            let (status, _, json) = read_json(res).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}");
            assert_eq!(json["error"]["code"], "invalid_request", "{uri}");
        }
    }

    #[tokio::test]
    async fn upgrade_checks_origin_before_upgrade_headers_and_ignores_ascii_case() {
        let (app, _) = test_app_with_settings(GatewaySettings::default(), Vec::new());

        // Behaviour 9 runs before behaviour 10 (plain GET without Upgrade headers).
        for origins in [
            vec![],
            vec!["null"],
            vec!["NULL"],
            vec!["http://evil.test"],
            vec![WEB_ORIGIN, WS_ORIGIN],
        ] {
            let mut builder = Request::builder().uri("/v1/ws");
            for origin in &origins {
                builder = builder.header(header::ORIGIN, *origin);
            }
            let res = app
                .clone()
                .oneshot(builder.body(Body::empty()).unwrap())
                .await
                .unwrap();
            let (status, _, json) = read_json(res).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{origins:?}");
            assert_eq!(json["error"]["code"], "permission_denied", "{origins:?}");
        }

        // Uppercase allowed Origin passes check 9 and reaches check 10 (400 invalid_request).
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/v1/ws")
                    .header(header::ORIGIN, WS_ORIGIN.to_ascii_uppercase())
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let (status, _, json) = read_json(res).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["error"]["code"], "invalid_request");
    }

    async fn send_raw_http(addr: std::net::SocketAddr, request: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = stream.read(&mut chunk).await.unwrap();
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            let text = String::from_utf8_lossy(&buf);
            if let Some(head_end) = text.find("\r\n\r\n") {
                if text.starts_with("HTTP/1.1 101") {
                    break;
                }
                let head = &text[..head_end];
                let content_length = head
                    .lines()
                    .find_map(|line| {
                        let (name, val) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| val.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                if buf.len() >= head_end + 4 + content_length {
                    break;
                }
            }
        }
        String::from_utf8(buf).unwrap()
    }

    #[tokio::test]
    async fn upgrade_admit_busy_and_shutting_down_return_429_and_503_with_retry_after() {
        let cidr = IpCidr {
            addr: "127.0.0.1".parse().unwrap(),
            prefix_len: 32,
        };
        let (app, gateway) = test_app_with_settings(
            GatewaySettings {
                max_pending_per_ip: 1,
                ..GatewaySettings::default()
            },
            vec![cidr],
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap();
        });

        let ip_a = "198.51.100.10".parse().unwrap();
        let held = gateway.admit(ip_a).unwrap();

        let make_req = |forwarded_ip: &str| {
            format!(
                "GET /v1/ws HTTP/1.1\r\n\
                 Host: {addr}\r\n\
                 Connection: Upgrade\r\n\
                 Upgrade: websocket\r\n\
                 Sec-WebSocket-Version: 13\r\n\
                 Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
                 Origin: {WEB_ORIGIN}\r\n\
                 X-Forwarded-For: {forwarded_ip}\r\n\r\n"
            )
        };

        // Busy IP gets 429 rate_limited with Retry-After: 5.
        let raw_busy = send_raw_http(addr, &make_req("198.51.100.10")).await;
        let (head, body) = raw_busy.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("HTTP/1.1 429 "), "{head}");
        assert!(
            head.lines()
                .any(|l| l.eq_ignore_ascii_case("retry-after: 5")),
            "{head}"
        );
        let json: Value = serde_json::from_str(body).unwrap();
        assert_eq!(json["error"]["code"], "rate_limited");

        // Another IP upgrades cleanly with 101 Switching Protocols.
        let raw_ok = send_raw_http(addr, &make_req("198.51.100.11")).await;
        assert!(raw_ok.starts_with("HTTP/1.1 101 "), "{raw_ok}");

        // Shutting down returns 503 unavailable with Retry-After: 5.
        drop(held);
        gateway.shutdown(Duration::from_millis(50)).await;
        let raw_shut = send_raw_http(addr, &make_req("198.51.100.12")).await;
        let (head, body) = raw_shut.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("HTTP/1.1 503 "), "{head}");
        assert!(
            head.lines()
                .any(|l| l.eq_ignore_ascii_case("retry-after: 5")),
            "{head}"
        );
        let json: Value = serde_json::from_str(body).unwrap();
        assert_eq!(json["error"]["code"], "unavailable");

        server.abort();
    }

    #[tokio::test]
    async fn ticket_endpoint_requires_session_and_origin() {
        let (app, _gw) = test_app_with_settings(GatewaySettings::default(), Vec::new());

        let no_cookie = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/ws-ticket")
                    .header(header::ORIGIN, WEB_ORIGIN)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let (status, _, json) = read_json(no_cookie).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(json["error"]["code"], "unauthenticated");

        let bad_origin = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/ws-ticket")
                    .header(header::COOKIE, "achilles_session=x")
                    .header(header::ORIGIN, "null")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let (status, _, json) = read_json(bad_origin).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(json["error"]["code"], "permission_denied");
    }

    #[test]
    fn ws_upgrade_helper_request_builds_valid_upgrade_headers() {
        let req = ws_upgrade_request("/v1/ws", &[WEB_ORIGIN]);
        assert_eq!(req.headers().get(header::UPGRADE).unwrap(), "websocket");
    }
}
