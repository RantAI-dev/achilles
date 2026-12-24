use std::sync::Arc;

use achilles_blobs::BlobService;
use achilles_core::config::AppEnv;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use axum::Router;
use axum::routing::get;
use tower_http::catch_panic::CatchPanicLayer;

use crate::auth;
use crate::blobs;
use crate::calendar;
use crate::calls::{self, CallsState};
use crate::chat::{self, ChatState};
use crate::crdt::CrdtState;
use crate::meetings::{self, LiveKitWebhookState, MeetingsState};
use crate::middleware;
use crate::notifications::{self, NotificationsState};
use crate::org::{self, OrgState};
use crate::ready::{self, AppState};
use crate::test_jobs::{self, TestJobsState};
use crate::web_guard;
use crate::workspace;
use crate::ws::{self, WsState};

/// Builds the HTTP router with `/health` and `/ready` only.
pub fn build_router(state: AppState) -> Router {
    build_router_with(state, Router::new())
}

/// Builds the HTTP router, mounts `extra` routes, attaches 404/405 fallbacks, and wraps all routes in standard layers.
pub fn build_router_with(state: AppState, extra: Router) -> Router {
    Router::new()
        .route("/health", get(ready::health))
        .route("/ready", get(ready::ready))
        .with_state(state)
        .merge(extra)
        .fallback(fallback_not_found)
        .method_not_allowed_fallback(fallback_method_not_allowed)
        // Applied inner-to-outer: panics become ApiError inside request_layer.
        .layer(CatchPanicLayer::custom(middleware::handle_panic))
        .layer(axum::middleware::from_fn(middleware::request_layer))
}

/// Builds the application router without the org endpoints and with S3 unconfigured: `/health`,
/// `/ready`, `/v1/auth/*` and `/v1/blobs/*` (the `blobs` routes answer 503), wrapped — outermost
/// first — in the request layer, CORS, the Origin guard and the panic catcher (plan: "Layer order
/// in build_app").
pub fn build_app(state: AppState, auth: auth::AuthState) -> Router {
    build_app_with_blobs(state, auth, None)
}

/// [`build_app`] with the blob service: `/v1/blobs/*` serves when `blobs` is `Some`.
pub fn build_app_with_blobs(
    state: AppState,
    auth: auth::AuthState,
    blobs: Option<Arc<BlobService>>,
) -> Router {
    layered(
        state,
        auth,
        blobs,
        crate::CompleteTasks::default(),
        Router::new(),
    )
}

/// The full application: [`build_app_with_blobs`] plus the W1-4 org endpoints, under the same layers.
pub fn build_app_with_org(
    state: AppState,
    org: OrgState,
    blobs: Option<Arc<BlobService>>,
) -> Router {
    let org = org.with_blobs(blobs.clone());
    let auth = org.auth.clone();
    let complete_tasks = org.complete_tasks().clone();
    layered(
        state,
        auth,
        blobs,
        complete_tasks,
        org::router().with_state(org),
    )
}

/// The full application: [`build_app_with_org`] plus the W1-6 realtime WebSocket routes, under the
/// same layers.
pub fn build_app_with_realtime(
    state: AppState,
    org: OrgState,
    blobs: Option<Arc<BlobService>>,
    ws: WsState,
) -> Router {
    let org = org.with_blobs(blobs.clone());
    let auth = org.auth.clone();
    let complete_tasks = org.complete_tasks().clone();
    let extra = Router::new()
        .merge(org::router().with_state(org))
        .merge(ws::router().with_state(ws));
    layered(state, auth, blobs, complete_tasks, extra)
}

/// The full application including W1-7 chat routes under `/v1/conversations*`.
pub fn build_app_with_chat(
    state: AppState,
    org: OrgState,
    blobs: Option<Arc<BlobService>>,
    ws: WsState,
    chat: ChatState,
) -> Router {
    let org = org.with_blobs(blobs.clone());
    let auth = org.auth.clone();
    let complete_tasks = org.complete_tasks().clone();
    let extra = Router::new()
        .merge(org::router().with_state(org))
        .merge(ws::router().with_state(ws))
        .merge(chat::router().with_state(chat));
    layered(state, auth, blobs, complete_tasks, extra)
}

/// The full application including W2-2 notification routes under `/v1/notifications*` and
/// `/v1/notification-settings`.
pub fn build_app_with_notifications(
    state: AppState,
    org: OrgState,
    blobs: Option<Arc<BlobService>>,
    ws: WsState,
    chat: ChatState,
    notifications: NotificationsState,
) -> Router {
    build_app_for_env(
        state,
        org,
        blobs,
        ws,
        chat,
        notifications,
        AppEnv::Production,
        None,
    )
}

/// The full application configured for `env`. Test-only routes are mounted only under
/// [`AppEnv::Test`].
#[allow(
    clippy::too_many_arguments,
    reason = "builder aggregates per-module states"
)]
pub fn build_app_for_env(
    state: AppState,
    org: OrgState,
    blobs: Option<Arc<BlobService>>,
    ws: WsState,
    chat: ChatState,
    notifications: NotificationsState,
    env: AppEnv,
    test_jobs: Option<TestJobsState>,
) -> Router {
    let org = org.with_blobs(blobs.clone());
    let auth = org.auth.clone();
    let complete_tasks = org.complete_tasks().clone();
    let extra = module_routes(org, ws, chat, notifications, None, env, test_jobs, None);
    layered(state, auth, blobs, complete_tasks, extra)
}

/// The full application including W3-5 meetings routes and the `/internal/webhooks/livekit`
/// webhook mounted outside `origin_guard` and CORS.
#[allow(
    clippy::too_many_arguments,
    reason = "builder aggregates per-module states"
)]
pub fn build_app_with_meetings(
    state: AppState,
    org: OrgState,
    blobs: Option<Arc<BlobService>>,
    ws: WsState,
    chat: ChatState,
    notifications: NotificationsState,
    meetings: MeetingsState,
    calls: CallsState,
    webhook: LiveKitWebhookState,
    env: AppEnv,
    test_jobs: Option<TestJobsState>,
) -> Router {
    build_app_with_meetings_and_crdt(
        state,
        org,
        blobs,
        ws,
        chat,
        notifications,
        meetings,
        calls,
        webhook,
        env,
        test_jobs,
        None,
    )
}

/// [`build_app_with_meetings`] plus the document sync routes under `/v1/crdt/*` when
/// `crdt` is `Some`, under the same layers.
#[allow(
    clippy::too_many_arguments,
    reason = "builder aggregates per-module states"
)]
pub fn build_app_with_meetings_and_crdt(
    state: AppState,
    org: OrgState,
    blobs: Option<Arc<BlobService>>,
    ws: WsState,
    chat: ChatState,
    notifications: NotificationsState,
    meetings: MeetingsState,
    calls: CallsState,
    webhook: LiveKitWebhookState,
    env: AppEnv,
    test_jobs: Option<TestJobsState>,
    crdt: Option<CrdtState>,
) -> Router {
    let org = org.with_blobs(blobs.clone());
    let auth = org.auth.clone();
    let complete_tasks = org.complete_tasks().clone();
    let extra = module_routes(
        org,
        ws,
        chat,
        notifications,
        Some(calls),
        env,
        test_jobs,
        crdt,
    )
    .merge(meetings::router().with_state(meetings));
    layered_with_webhook(state, auth, blobs, complete_tasks, extra, Some(webhook))
}

/// The module routes both app builders mount, so a module cannot be mounted in one and missed in
/// the other. Test-only routes are added only under [`AppEnv::Test`]. Meetings stay out: they need
/// a media plane, so only `build_app_with_meetings` mounts them.
#[allow(
    clippy::too_many_arguments,
    reason = "module_routes forwards each optional module state"
)]
fn module_routes(
    org: OrgState,
    ws: WsState,
    chat: ChatState,
    notifications: NotificationsState,
    calls: Option<CallsState>,
    env: AppEnv,
    test_jobs: Option<TestJobsState>,
    crdt: Option<CrdtState>,
) -> Router {
    let mut routes = Router::new()
        .merge(org::router().with_state(org.clone()))
        .merge(calendar::router().with_state(org.clone()))
        .merge(crate::docs::router().with_state(org.clone()))
        .merge(crate::office::router().with_state(org.clone()))
        .merge(workspace::router().with_state(org))
        .merge(ws::router().with_state(ws))
        .merge(chat::router().with_state(chat))
        .merge(notifications::router().with_state(notifications));
    if let Some(calls_state) = calls {
        routes = routes.merge(calls::router().with_state(calls_state));
    }
    if let Some(crdt_state) = crdt {
        routes = routes
            .merge(crate::office::sheet_export_router().with_state(crdt_state.clone()))
            .merge(crate::docs::export_router().with_state(crdt_state.clone()))
            .merge(crate::crdt::router().with_state(crdt_state));
    }
    if env == AppEnv::Test
        && let Some(test_jobs_state) = test_jobs
    {
        routes = routes.merge(test_jobs::router().with_state(test_jobs_state));
    }
    routes
}

fn layered(
    state: AppState,
    auth: auth::AuthState,
    blobs: Option<Arc<BlobService>>,
    complete_tasks: crate::CompleteTasks,
    extra: Router,
) -> Router {
    layered_with_webhook(state, auth, blobs, complete_tasks, extra, None)
}

fn layered_with_webhook(
    state: AppState,
    auth: auth::AuthState,
    blobs: Option<Arc<BlobService>>,
    complete_tasks: crate::CompleteTasks,
    extra: Router,
    webhook: Option<LiveKitWebhookState>,
) -> Router {
    let blob_state = blobs::BlobState::new(auth.clone(), blobs).with_complete_tasks(complete_tasks);
    let routes = Router::new()
        .route("/health", get(ready::health))
        .route("/ready", get(ready::ready))
        .with_state(state)
        .merge(auth::router().with_state(auth.clone()))
        .merge(blobs::router().with_state(blob_state))
        .merge(extra)
        .fallback(fallback_not_found)
        .method_not_allowed_fallback(fallback_method_not_allowed);
    // Applied inner-to-outer, so the outermost layer is added last: panics become ApiError inside
    // the guard and the CORS layer, and every request completes inside request_layer's span.
    let guarded = routes
        .layer(CatchPanicLayer::custom(middleware::handle_panic))
        .layer(axum::middleware::from_fn_with_state(
            auth.clone(),
            web_guard::origin_guard,
        ));
    let guarded = match web_guard::cors_layer(&auth.web) {
        Some(cors) => guarded.layer(cors),
        None => guarded,
    };
    let router = match webhook {
        Some(webhook_state) => {
            let webhook_routes = meetings::webhook::router()
                .with_state(webhook_state)
                .layer(CatchPanicLayer::custom(middleware::handle_panic));
            guarded.merge(webhook_routes)
        }
        None => guarded,
    };
    router.layer(axum::middleware::from_fn(middleware::request_layer))
}

async fn fallback_not_found() -> ApiError {
    ApiError::new(ErrorCode::NotFound)
}

async fn fallback_method_not_allowed() -> ApiError {
    ApiError::new(ErrorCode::MethodNotAllowed)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use std::future::Future;
    use std::pin::Pin;
    use std::time::Duration;

    use achilles_auth::{AuthService, AuthSettings, LogOnly};
    use achilles_core::config::{DbConfig, WebConfig};
    use achilles_db::Db;
    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use http_body_util::BodyExt;
    use serde_json::Value;
    use tower::ServiceExt;

    use super::*;
    use crate::ready::{ProbeError, ReadinessProbe};

    struct OkProbe;

    impl ReadinessProbe for OkProbe {
        fn check_postgres(
            &self,
        ) -> Pin<Box<dyn Future<Output = Result<(), ProbeError>> + Send + '_>> {
            Box::pin(async { Ok(()) })
        }
    }

    fn test_app() -> Router {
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
                web_origin: "http://web.allowed.test".to_owned(),
                session_ttl: Duration::from_secs(3600),
                session_idle_timeout: Duration::from_secs(1800),
            },
        ));
        let auth = auth::AuthState::new(
            auth_svc,
            WebConfig {
                cors_allowed_origins: Vec::new(),
                web_origin: "http://web.allowed.test".to_owned(),
                trusted_proxies: Vec::new(),
            },
            true,
            Duration::from_secs(3600),
        );
        build_app(
            AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
            auth,
        )
    }

    #[tokio::test]
    async fn blob_routes_require_session_before_503_or_path_validation() {
        let app = test_app();
        for (method, path) in [
            ("POST", "/v1/blobs"),
            ("GET", "/v1/blobs/not-a-uuid"),
            ("DELETE", "/v1/blobs/not-a-uuid"),
            ("POST", "/v1/blobs/not-a-uuid/complete"),
            ("GET", "/v1/blobs/not-a-uuid/download"),
        ] {
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(path)
                        .header("origin", "http://web.allowed.test")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::UNAUTHORIZED, "{method} {path}");
            let bytes = res.into_body().collect().await.unwrap().to_bytes();
            let json: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(json["error"]["code"], "unauthenticated", "{method} {path}");
        }
    }

    #[tokio::test]
    async fn blob_post_routes_sit_behind_origin_guard() {
        let app = test_app();
        for (method, path) in [("POST", "/v1/blobs"), ("DELETE", "/v1/blobs/not-a-uuid")] {
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(path)
                        .header(header::COOKIE, "achilles_session=x")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "{method} {path}");
            let bytes = res.into_body().collect().await.unwrap().to_bytes();
            let json: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(
                json["error"]["code"], "permission_denied",
                "{method} {path}"
            );
        }
    }
}
