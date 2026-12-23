//! The version list and the download of one version: one snapshot, the fields of odd rows, the
//! cursor's scope, who may read, no storage, and a fixed number of statements.

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{AuthService, AuthSettings, LogOnly};
use achilles_core::config::WebConfig;
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_server::{
    AppState, AuthState, OrgState, ProbeError, ReadinessProbe, build_app_with_org,
};
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::Value;
use sqlx::{Connection, PgConnection};
use tower::ServiceExt;
use uuid::Uuid;

use crate::events::Events;
use crate::history::{History, download, expect, history, list, listed, restore};
use crate::rows::release;
use crate::world::{Person, ROOMY, World, jpeg, put_thumbnail};

/// A connection that holds the version rows whole, so a read of them waits until [`release`].
async fn holding_versions(world: &World) -> PgConnection {
    let options = (*world.pool.connect_options()).clone();
    let mut conn = PgConnection::connect_with(&options).await.unwrap();
    sqlx::query("BEGIN").execute(&mut conn).await.unwrap();
    sqlx::query("LOCK TABLE workspace_file_versions IN ACCESS EXCLUSIVE MODE")
        .execute(&mut conn)
        .await
        .unwrap();
    conn
}

/// Adds version `id` with the first one's blob, makes it current and pins the first one.
async fn move_on(conn: &mut PgConnection, h: &History, id: Uuid) {
    sqlx::query(
        "INSERT INTO workspace_file_versions \
         (id, org_id, asset_id, version_number, blob_id, is_pinned) \
         SELECT $1, org_id, asset_id, 3, blob_id, false FROM workspace_file_versions \
         WHERE id = $2",
    )
    .bind(id)
    .bind(h.versions[0])
    .execute(&mut *conn)
    .await
    .unwrap();
    sqlx::query("UPDATE workspace_file_versions SET is_pinned = true WHERE id = $1")
        .bind(h.versions[0])
        .execute(&mut *conn)
        .await
        .unwrap();
    sqlx::query("UPDATE workspace_assets SET current_file_version_id = $2 WHERE id = $1")
        .bind(h.asset)
        .bind(id)
        .execute(&mut *conn)
        .await
        .unwrap();
}

/// The rows [`move_on`] wrote with plain SQL, counted into the ledger.
async fn recount(world: &World) {
    achilles_workspace::storage::reconcile_org(&world.pool, world.org)
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_list_shows_one_state_when_the_file_moves_on_while_it_runs() {
    let h = history(2, ROOMY).await;
    let mut holder = holding_versions(&h.world).await;
    let listing = h.world.spawn(list(&h.editor, h.asset, ""));
    h.world.queued(1, &listing).await;

    move_on(&mut holder, &h, Uuid::now_v7()).await;
    release(holder).await;

    let (status, page) = listing.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(listed(&page), [2, 1]);
    assert_eq!(page["pinnedCount"], 0);
    assert_eq!(page["data"][0]["isCurrent"], true);
    assert_eq!(page["data"][1]["isPinned"], false);
    recount(&h.world).await;
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_download_never_finds_a_version_made_after_the_caller_was_judged() {
    let h = history(2, ROOMY).await;
    let added = Uuid::now_v7();
    let mut holder = holding_versions(&h.world).await;
    let issued = h.world.spawn(download(&h.editor, h.asset, added, ""));
    h.world.queued(1, &issued).await;

    move_on(&mut holder, &h, added).await;
    release(holder).await;

    expect(&issued.await.unwrap(), StatusCode::NOT_FOUND, "not_found");
    recount(&h.world).await;
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_author_whose_account_is_gone_is_null() {
    let h = history(2, ROOMY).await;
    // What `ON DELETE SET NULL` leaves behind.
    h.world
        .set(
            "UPDATE workspace_file_versions SET created_by = NULL WHERE id = $1",
            h.versions[0],
        )
        .await;

    let page = h
        .world
        .ok(list(&h.editor, h.asset, ""), StatusCode::OK)
        .await;

    assert_eq!(page["data"][1]["createdBy"], Value::Null);
    assert_eq!(
        page["data"][0]["createdBy"]["id"],
        h.world.owner.id.to_string()
    );
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn kept_until_needs_a_superseded_unpinned_version() {
    let h = history(3, ROOMY).await;
    h.world
        .set(
            "UPDATE workspace_file_versions SET superseded_at = NULL WHERE id = $1",
            h.versions[0],
        )
        .await;
    // Superseded long ago and unpinned just now: the day after the unpin is the later one.
    h.world
        .set(
            "UPDATE workspace_file_versions SET superseded_at = '2026-01-01T00:00:00Z', \
             unpinned_at = '2026-06-01T08:30:00Z' WHERE id = $1",
            h.versions[1],
        )
        .await;
    let read = || list(&h.world.owner, h.asset, "");

    let page = h.world.ok(read(), StatusCode::OK).await;

    assert_eq!(page["data"][2]["supersededAt"], Value::Null);
    assert_eq!(page["data"][2]["keptUntil"], Value::Null);
    assert_eq!(page["data"][1]["keptUntil"], "2026-06-02T08:30:00.000Z");
    assert_eq!(page["data"][0]["keptUntil"], Value::Null);

    h.world
        .set(
            "UPDATE workspace_file_versions SET is_pinned = true WHERE id = $1",
            h.versions[1],
        )
        .await;
    let page = h.world.ok(read(), StatusCode::OK).await;
    assert_eq!(page["data"][1]["keptUntil"], Value::Null);
    assert_eq!(page["pinnedCount"], 1);
    assert_eq!(page["pinLimit"], 200);
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_without_a_name_of_its_own_shows_the_blobs() {
    let h = history(2, ROOMY).await;
    h.world
        .set(
            "UPDATE workspace_file_versions SET filename = NULL WHERE id = $1",
            h.versions[0],
        )
        .await;
    h.world
        .set(
            "UPDATE blobs SET filename = 'legacy.bin' WHERE id = $1",
            h.blobs[0],
        )
        .await;
    let who = &h.world.owner;

    let page = h.world.ok(list(who, h.asset, ""), StatusCode::OK).await;
    let request = download(who, h.asset, h.versions[0], "");
    let issued = h.world.ok(request, StatusCode::OK).await;
    let request = restore(who, h.asset, h.versions[0], h.versions[1]);
    let restored = h.world.ok(request, StatusCode::CREATED).await;

    assert_eq!(page["data"][1]["filename"], "legacy.bin");
    assert_eq!(issued["filename"], "legacy.bin");
    assert_eq!(restored["version"]["filename"], "legacy.bin");
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_download_names_the_version_and_its_thumbnail() {
    let world = World::new(ROOMY).await;
    let (asset, _) = world.file(&jpeg(1)).await;
    let first = world.versions(asset).await[0].id;
    let drawn = put_thumbnail(&world.owner, asset, Some(first));
    world.ok(drawn, StatusCode::OK).await;
    let (_, answer) = world.new_version(&world.owner, asset, &jpeg(2)).await;
    let second = crate::world::id_of(&answer["version"]["id"]);

    let file = download(&world.owner, asset, first, "");
    let file = world.ok(file, StatusCode::OK).await;
    let thumbnail = download(&world.owner, asset, first, "?variant=thumbnail");
    let thumbnail = world.ok(thumbnail, StatusCode::OK).await;
    let none = download(&world.owner, asset, second, "?variant=thumbnail");

    assert_eq!(file["filename"], "first.bin");
    assert_eq!(thumbnail["filename"], "thumbnail.jpg");
    expect(&world.send(none).await, StatusCode::NOT_FOUND, "not_found");
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_viewer_may_neither_list_nor_download() {
    let h = history(2, ROOMY).await;
    let viewer = h.world.member("viewer@acme.test").await;
    h.world.grant(h.asset, &viewer, "viewer").await;

    for request in [
        list(&viewer, h.asset, ""),
        download(&viewer, h.asset, h.versions[0], ""),
    ] {
        let reply = h.world.send(request).await;
        expect(&reply, StatusCode::FORBIDDEN, "permission_denied");
    }
    h.world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_or_a_cursor_of_another_file_is_refused() {
    let h = history(2, ROOMY).await;
    let (other, _) = h.world.file(&jpeg(1)).await;
    h.world.new_version(&h.world.owner, other, &jpeg(2)).await;
    let foreign = h.world.versions(other).await[0].id;
    let who = &h.world.owner;
    let page = h
        .world
        .ok(list(who, other, "?limit=1"), StatusCode::OK)
        .await;
    let cursor = page["nextCursor"].as_str().unwrap();

    let request = download(who, h.asset, foreign, "");
    expect(
        &h.world.send(request).await,
        StatusCode::NOT_FOUND,
        "not_found",
    );
    let request = list(who, h.asset, &format!("?cursor={cursor}"));
    let reply = h.world.send(request).await;
    expect(&reply, StatusCode::BAD_REQUEST, "invalid_request");
    assert_eq!(reply.1["error"]["errors"][0]["field"], "/cursor");
    let request = list(who, other, &format!("?cursor={cursor}"));
    let rest = h.world.ok(request, StatusCode::OK).await;
    assert_eq!(listed(&rest), [1]);
    h.world.finish().await;
}

struct OkProbe;
impl ReadinessProbe for OkProbe {
    fn check_postgres(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), ProbeError>> + Send + '_>>
    {
        Box::pin(async { Ok(()) })
    }
}

/// One request to the same database through a server that has no object storage.
async fn without_storage(
    world: &World,
    who: &Person,
    method: &str,
    uri: String,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let origin = "http://web.allowed.test";
    let settings = AuthSettings {
        web_origin: origin.to_owned(),
        session_ttl: Duration::from_secs(3600),
        session_idle_timeout: Duration::from_secs(1800),
    };
    let auth = AuthService::new(world.pool.clone(), Arc::new(LogOnly), settings);
    let web = WebConfig {
        cors_allowed_origins: Vec::new(),
        web_origin: origin.to_owned(),
        trusted_proxies: Vec::new(),
    };
    let auth = AuthState::new(Arc::new(auth), web, true, Duration::from_secs(3600));
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(world.pool.clone()));
    let org = OrgState::new(auth, world.pool.clone(), perm);
    let app = build_app_with_org(
        AppState::new(Arc::new(OkProbe), Duration::from_millis(100)),
        org,
        None,
    );
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::COOKIE, &who.cookie)
        .header(header::ORIGIN, origin)
        .header(header::CONTENT_TYPE, "application/json")
        .body(body.map_or_else(Body::empty, |value| Body::from(value.to_string())))
        .unwrap();
    let res = app.oneshot(request).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_storage_only_the_download_is_unavailable() {
    let h = history(2, ROOMY).await;
    let who = &h.world.owner;
    let base = format!("/v1/workspace/assets/{}/versions", h.asset);
    let first = h.versions[0];

    // Also for a malformed id: storage is judged before the request is read.
    for uri in [
        format!("{base}/{first}/download"),
        format!("{base}/latest/download"),
    ] {
        let reply = without_storage(&h.world, who, "GET", uri, None).await;
        expect(&reply, StatusCode::SERVICE_UNAVAILABLE, "unavailable");
    }
    let (status, page) = without_storage(&h.world, who, "GET", base.clone(), None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    let body = serde_json::json!({ "expectedCurrentVersionId": h.versions[1] });
    let uri = format!("{base}/{first}/restore");
    let (status, answer) = without_storage(&h.world, who, "POST", uri, Some(body)).await;
    assert_eq!(status, StatusCode::CREATED, "{answer}");
    h.world.finish().await;
}

/// The statements one list of the file runs; sqlx logs one event with `db.statement` for each.
async fn statements(world: &World, asset: Uuid) -> usize {
    let read = || list(&world.owner, asset, "?limit=100");
    world.ok(read(), StatusCode::OK).await;
    let events = Events::default();
    let guard = events.install();
    world.ok(read(), StatusCode::OK).await;
    drop(guard);
    events
        .recorded()
        .iter()
        .filter(|event| event.field("db.statement").is_some())
        .count()
}

// One thread, so every statement of the request is logged on the thread that counts.
#[tokio::test]
async fn three_hundred_versions_list_with_the_statements_of_two() {
    let h = history(2, ROOMY).await;
    let few = statements(&h.world, h.asset).await;
    // Two authors in turn, so a read per author would show.
    sqlx::query(
        "INSERT INTO workspace_file_versions \
         (id, org_id, asset_id, version_number, blob_id, created_by) \
         SELECT gen_random_uuid(), org_id, asset_id, n, blob_id, \
                CASE WHEN n % 2 = 0 THEN $2 ELSE created_by END \
         FROM workspace_file_versions, generate_series(3, 300) AS n WHERE id = $1",
    )
    .bind(h.versions[0])
    .bind(h.editor.id)
    .execute(&h.world.pool)
    .await
    .unwrap();

    let many = statements(&h.world, h.asset).await;

    // A recorder that saw nothing would make any two counts equal.
    assert!(few >= 5, "{few} statements");
    assert_eq!(many, few);
    recount(&h.world).await;
    h.world.finish().await;
}
