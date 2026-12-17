#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The document ticket route in-process against PostgreSQL: a caller with no grant on an
//! existing asset and a caller asking for a missing asset get the same 404 `not_found`
//! answer, byte for byte apart from the request id. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashSet;
use std::future::Future;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::asset_kind::AssetKind;
use achilles_core::config::WebConfig;
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_realtime::BoxFuture;
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, VisibilityError,
};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use achilles_server::crdt::boot;
use achilles_server::crdt::router as crdt_router;
use achilles_server::{AppState, AuthState, ProbeError, ReadinessProbe, build_router_with};
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::{WorkspaceCaller, WorkspaceHooks, WorkspaceService};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use pg::TestDb;
use serde_json::Value;
use sqlx::PgPool;
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

const WEB_ORIGIN: &str = "http://web.allowed.test";
const PASSWORD: &str = "correcthorsebatterystaple";

struct OkProbe;

impl ReadinessProbe for OkProbe {
    fn check_postgres(&self) -> Pin<Box<dyn Future<Output = Result<(), ProbeError>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }
}

struct InactiveSessions;

impl SessionCheck for InactiveSessions {
    fn session_by_id(
        &self,
        _session_id: Uuid,
    ) -> BoxFuture<'_, Result<achilles_auth::SessionContext, SessionCheckError>> {
        Box::pin(async { Err(SessionCheckError::Inactive) })
    }
}

struct EmptyVisibility;

impl PresenceVisibility for EmptyVisibility {
    fn visible<'a>(
        &'a self,
        _viewer: &'a achilles_auth::SessionContext,
        _targets: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashSet<Uuid>, VisibilityError>> {
        Box::pin(async { Ok(HashSet::new()) })
    }
}

fn client() -> ClientInfo {
    ClientInfo {
        ip: IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
        user_agent: None,
    }
}

/// Invites one member into the org and opens their session; returns their id and cookie.
async fn invite_member(
    pool: &PgPool,
    auth_svc: &AuthService,
    org_id: Uuid,
    invited_by: Uuid,
    email: &str,
    name: &str,
) -> (Uuid, String) {
    let mut tx = pool.begin().await.unwrap();
    let prepared = auth_svc
        .prepare_invite(
            &mut tx,
            NewInvite {
                org_id,
                email: email.to_owned(),
                display_name: name.to_owned(),
                role: OrgRole::Member,
                invited_by: Some(invited_by),
            },
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let token = prepared.link.rsplit_once("/invite/").unwrap().1;
    let session = auth_svc
        .accept_invite(token, PASSWORD, None, &client())
        .await
        .unwrap();
    (
        prepared.user_id,
        format!("achilles_session={}", session.token),
    )
}

async fn request_ticket(app: &Router, cookie: &str, asset_id: Uuid) -> (StatusCode, Value) {
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/v1/crdt/{asset_id}/ws-ticket"))
                .header(header::COOKIE, cookie)
                .header(header::ORIGIN, WEB_ORIGIN)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let json: Value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (status, json)
}

#[tokio::test]
async fn ticket_route_answers_one_404_for_no_access_and_for_missing() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let auth_svc = Arc::new(AuthService::new(
        pool.clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ));

    let org_id = Uuid::now_v7();
    let owner_id = Uuid::now_v7();
    let mut tx = pool.begin().await.unwrap();
    let owner_invite = create_org_with_owner(
        &mut tx,
        &auth_svc,
        OrgCreation::Bootstrap,
        org_id,
        "Acme",
        owner_id,
        "owner@acme.test",
        "Owner",
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let owner_token = owner_invite.link.rsplit_once("/invite/").unwrap().1;
    let owner_session = auth_svc
        .accept_invite(owner_token, PASSWORD, None, &client())
        .await
        .unwrap();
    let owner_cookie = format!("achilles_session={}", owner_session.token);
    let (_stranger_id, stranger_cookie) = invite_member(
        &pool,
        &auth_svc,
        org_id,
        owner_id,
        "alice@acme.test",
        "Alice",
    )
    .await;

    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let workspace = WorkspaceService::new(pool.clone(), perm, WorkspaceHooks::default());
    let owner_caller = WorkspaceCaller {
        user_id: owner_id,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    };
    let view = workspace
        .create_asset(
            &owner_caller,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();

    let tickets = Arc::new(TicketStore::new(
        Arc::new(SystemClock),
        TicketSettings::default(),
    ));
    let gateway = Gateway::new(
        GatewaySettings::default(),
        tickets.clone(),
        Arc::new(InactiveSessions),
        Arc::new(EmptyVisibility),
        Arc::new(BroadcastBus::new(16)),
    );
    let auth = AuthState::new(
        auth_svc.clone(),
        WebConfig {
            cors_allowed_origins: Vec::new(),
            web_origin: WEB_ORIGIN.to_owned(),
            trusted_proxies: Vec::new(),
        },
        false,
        Duration::from_secs(3600),
    );
    let boot = boot::build(
        pool.clone(),
        workspace.clone(),
        Arc::new(Notify::new()),
        tickets,
        gateway,
        auth,
        vec![WEB_ORIGIN.to_owned()],
        1_048_576,
        Duration::from_secs(10),
    )
    .unwrap();
    let app = build_router_with(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        crdt_router().with_state(boot.state.clone()),
    );

    // Positive control: the route exists and the owner gets a ticket.
    let (status, _body) = request_ticket(&app, &owner_cookie, view.id).await;
    assert_eq!(status, StatusCode::CREATED, "the owner gets a ticket");

    let (no_access_status, no_access) = request_ticket(&app, &stranger_cookie, view.id).await;
    let (missing_status, missing) = request_ticket(&app, &owner_cookie, Uuid::now_v7()).await;

    assert_eq!(no_access_status, StatusCode::NOT_FOUND);
    assert_eq!(missing_status, StatusCode::NOT_FOUND);
    assert_eq!(no_access["error"]["code"], "not_found");
    assert_eq!(
        missing["error"]["code"], no_access["error"]["code"],
        "missing and no-access share the code"
    );
    assert_eq!(
        missing["error"]["message"], no_access["error"]["message"],
        "missing and no-access share the message"
    );

    boot.drain_after_gateway().await;
    db.finish().await;
}
