#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The document ticket route in-process against PostgreSQL: a caller with no grant on an
//! existing asset and a caller asking for a missing asset get the same 404 `not_found`
//! answer, byte for byte apart from the request id. The state route answers 503 before
//! loading anything when every merge slot is held. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::collections::HashSet;
use std::future::Future;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_core::asset_kind::AssetKind;
use achilles_core::config::WebConfig;
use achilles_core::workspace_hooks::{StorageHookError, UploadReservationReleaser};
use achilles_crdt::{CompactKind, CompactOutcome};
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
use achilles_workspace::assets::{AssetView, CreateAssetInput};
use achilles_workspace::{WorkspaceCaller, WorkspaceHooks, WorkspaceService};
use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode, header};
use http_body_util::BodyExt;
use pg::TestDb;
use serde_json::Value;
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;
use yrs::{Doc, Transact, Xml, XmlElementPrelim, XmlFragment};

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

/// The hooks boot registers, from the same workspace hooks boot calls.
fn workspace_hooks() -> WorkspaceHooks {
    let contributors = achilles_server::storage_boot::quota_contributors();
    achilles_server::storage_boot::workspace_hooks(1_000_000, &contributors).unwrap()
}

/// A releaser double that records the org and blob ids of every release.
#[derive(Default)]
struct CountingReleaser {
    calls: Mutex<Vec<(Uuid, Vec<Uuid>)>>,
}

impl CountingReleaser {
    fn calls(&self) -> Vec<(Uuid, Vec<Uuid>)> {
        self.calls.lock().unwrap().clone()
    }
}

impl UploadReservationReleaser<PgConnection> for CountingReleaser {
    fn release_pinned<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        org_id: Uuid,
        blob_ids: &'a [Uuid],
    ) -> achilles_core::meetings::BoxFuture<'a, Result<u64, StorageHookError>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push((org_id, blob_ids.to_vec()));
            Ok(blob_ids.len() as u64)
        })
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

async fn request_state(
    app: &Router,
    cookie: &str,
    asset_id: Uuid,
) -> (StatusCode, HeaderMap, Value) {
    request_get(app, cookie, format!("/v1/crdt/{asset_id}/state")).await
}

async fn request_get(app: &Router, cookie: &str, uri: String) -> (StatusCode, HeaderMap, Value) {
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(uri)
                .header(header::COOKIE, cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let json: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, headers, json)
}

/// The document routes over a fresh database, with one organization, its owner signed in, and an empty
/// document of theirs.
struct Served {
    db: TestDb,
    pool: PgPool,
    auth_svc: Arc<AuthService>,
    org_id: Uuid,
    owner_id: Uuid,
    owner_cookie: String,
    view: AssetView,
    boot: boot::CrdtBoot,
    app: Router,
}

async fn serve() -> Served {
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
        &workspace_hooks(),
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
    Served {
        db,
        pool,
        auth_svc,
        org_id,
        owner_id,
        owner_cookie,
        view,
        boot,
        app,
    }
}

#[tokio::test]
async fn ticket_route_answers_one_404_for_no_access_and_for_missing() {
    let Served {
        db,
        pool,
        auth_svc,
        org_id,
        owner_id,
        owner_cookie,
        view,
        boot,
        app,
    } = serve().await;
    let (_stranger_id, stranger_cookie) = invite_member(
        &pool,
        &auth_svc,
        org_id,
        owner_id,
        "alice@acme.test",
        "Alice",
    )
    .await;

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

#[tokio::test]
async fn state_route_answers_503_before_loading_when_every_merge_slot_is_held() {
    let Served {
        db,
        pool,
        org_id,
        owner_cookie,
        view,
        boot,
        app,
        ..
    } = serve().await;

    // A head pointing at a snapshot with no payload row: reaching load_state answers
    // 500, so the 503 below proves the load never ran. The access check reads neither
    // table, so it still passes for the owner.
    let snapshot_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO crdt_snapshots (id, org_id, asset_id, generation, compacted_seq, \
         kind, name, size_bytes, sha256, compression, storage_backend, storage_key) \
         VALUES ($1, $2, $3, 1, 0, 'working', NULL, 1, $4, 'zstd', 'pg', NULL)",
    )
    .bind(snapshot_id)
    .bind(org_id)
    .bind(view.id)
    .bind(vec![0_u8; 32])
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crdt_heads (id, org_id, asset_id, generation, last_seq, \
         compacted_seq, current_snapshot_id) VALUES ($1, $2, $3, 1, 0, 0, $4)",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(view.id)
    .bind(snapshot_id)
    .execute(&pool)
    .await
    .unwrap();

    let permits = boot.state.merge_permits();
    let mut held = Vec::new();
    while let Ok(permit) = Arc::clone(&permits).try_acquire_owned() {
        held.push(permit);
    }
    assert!(!held.is_empty(), "the state route has merge slots to hold");

    let naming = Request::builder()
        .method("POST")
        .uri(format!("/v1/crdt/{}/versions", view.id))
        .header(header::COOKIE, &owner_cookie)
        .header(header::ORIGIN, WEB_ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"name":"Draft"}"#))
        .unwrap();
    let res = app.clone().oneshot(naming).await.unwrap();
    assert_eq!(
        res.status(),
        StatusCode::SERVICE_UNAVAILABLE,
        "naming the live state merges too, so it needs a slot"
    );
    assert!(res.headers().contains_key(header::RETRY_AFTER));

    let (status, headers, body) = request_state(&app, &owner_cookie, view.id).await;
    assert_eq!(
        status,
        StatusCode::SERVICE_UNAVAILABLE,
        "every slot held answers 503, before any load: {body}"
    );
    assert_eq!(body["error"]["code"], "unavailable");
    let retry_after = headers
        .get(header::RETRY_AFTER)
        .expect("the 503 carries Retry-After");
    assert!(
        retry_after
            .to_str()
            .unwrap()
            .parse::<u64>()
            .is_ok_and(|seconds| seconds > 0),
        "a positive Retry-After: {retry_after:?}"
    );

    let version = format!("/v1/crdt/{}/versions/{snapshot_id}/state", view.id);
    let (status, headers, body) = request_get(&app, &owner_cookie, version.clone()).await;
    assert_eq!(
        status,
        StatusCode::SERVICE_UNAVAILABLE,
        "a version is a whole state in memory too, so it needs a slot: {body}"
    );
    assert_eq!(body["error"]["code"], "unavailable");
    assert!(headers.contains_key(header::RETRY_AFTER));

    drop(held);
    let (status, _headers, body) = request_get(&app, &owner_cookie, version).await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "a working snapshot is not a version: {body}"
    );
    let (status, _headers, body) = request_state(&app, &owner_cookie, view.id).await;
    assert_eq!(
        status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "with a slot free the payload-less snapshot fails the load: {body}"
    );
    assert_eq!(body["error"]["code"], "internal");

    boot.drain_after_gateway().await;
    db.finish().await;
}

/// Waits until a statement of this database waits for a table lock.
async fn wait_for_a_blocked_statement(pool: &PgPool) {
    for _ in 0..200 {
        let blocked: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted \
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database()))",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if blocked {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("no statement waits for the lock");
}

#[tokio::test]
async fn a_version_read_refuses_an_editor_deactivated_after_the_session_check() {
    let Served {
        db,
        pool,
        org_id,
        owner_id,
        owner_cookie,
        view,
        boot,
        app,
        ..
    } = serve().await;
    let naming = Request::builder()
        .method("POST")
        .uri(format!("/v1/crdt/{}/versions", view.id))
        .header(header::COOKIE, &owner_cookie)
        .header(header::ORIGIN, WEB_ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"name":"Draft for legal"}"#))
        .unwrap();
    let res = app.clone().oneshot(naming).await.unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);
    let named = res.into_body().collect().await.unwrap().to_bytes();
    let named: Value = serde_json::from_slice(&named).unwrap();
    let id = named["id"].as_str().unwrap();
    let version = format!("/v1/crdt/{}/versions/{id}/state", view.id);
    let (status, _headers, _body) = request_get(&app, &owner_cookie, version.clone()).await;
    assert_eq!(status, StatusCode::OK, "an editor reads the version");

    // The request passes the session check and stops at the first look at the document. The membership
    // ends there, which only the check inside the read's own snapshot sees.
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE workspace_assets IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *tx)
        .await
        .unwrap();
    let (reader, cookie) = (app.clone(), owner_cookie.clone());
    let reading = tokio::spawn(async move { request_get(&reader, &cookie, version).await });
    wait_for_a_blocked_statement(&pool).await;
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(org_id)
        .bind(owner_id)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let (status, _headers, body) = reading.await.unwrap();
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["error"]["code"], "permission_denied");

    boot.drain_after_gateway().await;
    db.finish().await;
}

/// One boot store after a compaction that pinned a ready blob carrying a reservation.
struct ReservedBlobBoot {
    db: TestDb,
    pool: PgPool,
    org_id: Uuid,
    blob_id: Uuid,
    boot: boot::CrdtBoot,
}

/// Builds the boot store over `hooks`' releaser, inserts a ready blob with a
/// 100-byte upload reservation, and compacts one update referencing it through
/// `compaction_store()`.
async fn reserved_blob_boot(hooks: WorkspaceHooks) -> ReservedBlobBoot {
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
    let _owner_session = auth_svc
        .accept_invite(owner_token, PASSWORD, None, &client())
        .await
        .unwrap();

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
        &hooks,
        Arc::new(Notify::new()),
        tickets,
        gateway,
        auth,
        vec![WEB_ORIGIN.to_owned()],
        1_048_576,
        Duration::from_secs(10),
    )
    .unwrap();
    let store = boot.compaction_store();

    // A ready blob with a 100-byte upload reservation, as an embedded image upload leaves.
    let blob_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, \
         storage_key, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, 'image/png', 'picture.png', 'ready', $5, \
         now() + interval '1 hour', now())",
    )
    .bind(blob_id)
    .bind(org_id)
    .bind(vec![0_u8; 32])
    .bind(100_i64)
    .bind(format!("blobs/{org_id}/{blob_id}"))
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, $2) \
         ON CONFLICT (org_id) DO UPDATE \
         SET reserved_bytes = workspace_org_storage.reserved_bytes + EXCLUDED.reserved_bytes",
    )
    .bind(org_id)
    .bind(100_i64)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + interval '1 hour')",
    )
    .bind(org_id)
    .bind(blob_id)
    .bind(100_i64)
    .execute(&pool)
    .await
    .unwrap();

    // One update referencing the blob: an image element in the document root.
    let doc = Doc::new();
    let fragment = doc.get_or_insert_xml_fragment("default");
    let update = {
        let mut txn = doc.transact_mut();
        let image = fragment.push_back(&mut txn, XmlElementPrelim::empty("image"));
        image.insert_attribute(&mut txn, "src", format!("/v1/blobs/{blob_id}"));
        txn.encode_update_v1()
    };

    store
        .append_updates(org_id, view.id, 1, &[&update])
        .await
        .unwrap();
    let outcome = store.compact(view.id, CompactKind::Working).await.unwrap();
    assert!(
        matches!(outcome, CompactOutcome::Compacted { .. }),
        "the compaction wrote a snapshot: {outcome:?}"
    );

    ReservedBlobBoot {
        db,
        pool,
        org_id,
        blob_id,
        boot,
    }
}

#[tokio::test]
async fn compaction_through_the_boot_store_releases_the_pinned_blobs_reservation() {
    let setup = reserved_blob_boot(workspace_hooks()).await;
    let org_id = setup.org_id;
    let blob_id = setup.blob_id;
    let pool = &setup.pool;

    let pins: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM crdt_snapshot_blob_pins WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(pins, 1, "the compaction pinned the blob");
    let reservations: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_upload_reservations \
         WHERE org_id = $1 AND blob_id = $2",
    )
    .bind(org_id)
    .bind(blob_id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(reservations, 0, "the pinned blob's reservation is released");
    let reserved_bytes: Option<i64> =
        sqlx::query_scalar("SELECT reserved_bytes FROM workspace_org_storage WHERE org_id = $1")
            .bind(org_id)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(
        reserved_bytes,
        Some(0),
        "no reserved bytes stay on the org ledger"
    );

    setup.boot.drain_after_gateway().await;
    setup.db.finish().await;
}

#[tokio::test]
async fn the_boot_store_compacts_with_the_releaser_it_is_given() {
    let counting = Arc::new(CountingReleaser::default());
    let hooks = WorkspaceHooks::builder()
        .with_reservation_releaser(counting.clone())
        .build()
        .unwrap();
    let setup = reserved_blob_boot(hooks).await;

    let calls = counting.calls();
    assert_eq!(
        calls.len(),
        1,
        "the given releaser saw the release: {calls:?}"
    );
    assert_eq!(calls[0].0, setup.org_id);
    assert_eq!(calls[0].1, vec![setup.blob_id]);

    setup.boot.drain_after_gateway().await;
    setup.db.finish().await;
}
