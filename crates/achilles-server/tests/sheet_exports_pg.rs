#![cfg(all(feature = "pg-tests", target_os = "linux"))]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `POST /v1/sheets/{assetId}/exports` through the booted router, with the real server binary as
//! the child: who gets a file, what it holds, and the places and turns an export takes. Needs
//! `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "doc_from_chat_pg/support.rs"]
mod support;
// The document writer of the sheet handler's tests.
#[path = "../../achilles-sheets/tests/support/mod.rs"]
mod sheets;

#[path = "sheet_exports_pg/places.rs"]
mod places;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use achilles_auth::OrgRole;
use achilles_blobs::{BoxFuture, ObjectStore, StoreError, VerifiedObject};
use achilles_office::{OfficePermit, OfficeSemaphore, OfficeWorker};
use achilles_server::office::exports::{ExportServices, RunningExports};
use axum::http::{HeaderMap, StatusCode, header};
use bytes::Bytes;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sheets::{AnySpec, SheetSpec, build, entry, int, map, text};
use support::{Call, Person, World, call, commit, exec, id_of, logged};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tower::ServiceExt;
use uuid::Uuid;

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");
const GATE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/gated-child.sh");
const BUDGET_CSV: &str = "Item,Cost\r\nRent,1200\r\nPower,80\r\nTotal,1280";
const AUDITED: &str = "SELECT count(*) FROM audit_logs WHERE action = 'workspace.export_created' \
                       AND metadata ->> 'format' = 'csv' AND object_id = $1";

/// What reached the object store.
#[derive(Clone)]
struct Put {
    disposition: String,
    bytes: Bytes,
}

/// Keeps what is put, holds every put while `closed` says so and gives an import its `source`.
struct Store {
    source: Mutex<Bytes>,
    puts: Mutex<Vec<Put>>,
    closed: watch::Sender<bool>,
}

impl Store {
    fn puts(&self) -> Vec<Put> {
        self.puts.lock().unwrap().clone()
    }
}

impl ObjectStore for Store {
    fn head<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<Option<u64>, StoreError>> {
        Box::pin(async { Ok(None) })
    }
    fn copy<'a>(&'a self, _from: &'a str, _to: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }
    fn read_verified<'a>(
        &'a self,
        _key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedObject, StoreError>> {
        Box::pin(async { Err(StoreError::Missing) })
    }
    fn read_head<'a>(
        &'a self,
        _key: &'a str,
        _max: usize,
    ) -> BoxFuture<'a, Result<Vec<u8>, StoreError>> {
        Box::pin(async { Ok(self.source.lock().unwrap().to_vec()) })
    }
    fn delete<'a>(&'a self, _key: &'a str) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }
    fn put_with_content_disposition<'a>(
        &'a self,
        _key: &'a str,
        bytes: Bytes,
        _content_type: &'a str,
        content_disposition: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            self.puts.lock().unwrap().push(Put {
                disposition: content_disposition.unwrap_or_default().to_owned(),
                bytes,
            });
            let mut closed = self.closed.subscribe();
            closed.wait_for(|closed| !closed).await.unwrap();
            Ok(())
        })
    }
}

/// A child that waits for the test: the gate script in a directory of its own.
struct Gate(PathBuf);

impl Gate {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("sheet-export-gate-{}", Uuid::now_v7()));
        std::fs::create_dir(&dir).unwrap();
        std::os::unix::fs::symlink(GATE, dir.join("child")).unwrap();
        std::os::unix::fs::symlink(BIN, dir.join("real")).unwrap();
        Self(dir)
    }

    fn open(&self) {
        std::fs::write(self.0.join("go"), "").unwrap();
    }

    /// Makes the child run this shell line instead of the task.
    fn fate(&self, line: &str) {
        std::fs::write(self.0.join("fate"), line).unwrap();
    }

    /// The process of the first child, once one has started.
    fn child(&self) -> Option<String> {
        let link = std::fs::read_link(self.0.join("started")).ok()?;
        Some(link.to_str().unwrap().to_owned())
    }
}

impl Drop for Gate {
    fn drop(&mut self) {
        // Lets a child that still waits end. The links go, not what they point to.
        let _ = std::fs::write(self.0.join("go"), "");
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Exports {
    world: World,
    store: Arc<Store>,
    places: Arc<OfficeSemaphore>,
    /// The router's export services made a second time, on the same turns and places.
    services: ExportServices,
}

impl Exports {
    /// A server with `places` places for Office children, running `child` as the child.
    async fn new(places: usize, child: impl Into<PathBuf>) -> Self {
        let places = Arc::new(OfficeSemaphore::with_wait_timeout(
            places,
            Duration::from_millis(200),
        ));
        let store = Arc::new(Store {
            source: Mutex::default(),
            puts: Mutex::default(),
            closed: watch::Sender::new(false),
        });
        let running = RunningExports::default();
        let child = Arc::new(OfficeWorker::with_program(child));
        let mut kept = None;
        let world = World::with_services(store.clone(), |pool, blobs, perm| {
            let services = || ExportServices {
                blobs: Arc::clone(&blobs),
                store: store.clone(),
                semaphore: Arc::clone(&places),
                running: running.clone(),
                child: Some(Arc::clone(&child)),
                pool: pool.clone(),
                perm: Arc::clone(&perm),
            };
            kept = Some(services());
            Some(services())
        })
        .await;
        Self {
            world,
            store,
            places,
            services: kept.unwrap(),
        }
    }

    async fn gated(places: usize) -> (Self, Gate) {
        let gate = Gate::new();
        let server = Self::new(places, gate.0.join("child")).await;
        (server, gate)
    }

    async fn sheet(&self, title: &str) -> Uuid {
        self.world.asset(&self.world.owner, "sheet", title).await
    }

    /// The owner's sheet "Office budget" with the sheet "January": a formula and a hidden row.
    async fn budget(&self) -> Uuid {
        let mut january = SheetSpec::new("s1", 4, 3)
            .named("January")
            .cell("r1:c1", text("Item"))
            .cell("r1:c2", text("Cost"))
            .cell("r2:c1", text("Rent"))
            .cell("r2:c2", int(1200))
            .cell("r3:c1", text("Power"))
            .cell("r3:c2", int(80))
            .cell("r4:c1", text("Total"))
            .cell("r4:c2", text("=SUM(`r2,c2:r3,c2`)"));
        january.row_props = vec![entry("r3", map(&[("hidden", AnySpec::Bool(true))]))];
        let asset = self.sheet("Office budget").await;
        self.write(asset, &[january]).await;
        asset
    }

    async fn write(&self, asset: Uuid, content: &[SheetSpec]) {
        let update = build(content, &[]).bytes;
        let store = self.world.boot.compaction_store();
        store
            .append_updates(self.world.org_id, asset, 1, &[&update])
            .await
            .unwrap();
    }

    async fn grant(&self, asset: Uuid, name: &str, role: OrgRole, access: &str) -> (Person, Uuid) {
        let person = self.world.person(name, role).await;
        let uri = format!("/v1/workspace/assets/{asset}/grants");
        let body = json!({ "email": format!("{name}@acme.test"), "role": access });
        let request = call(&self.world.owner, "POST", uri, Some(body));
        let grant = self.world.ok(request, StatusCode::CREATED).await;
        (person, id_of(&grant["id"]))
    }

    async fn send(&self, request: Call) -> (StatusCode, HeaderMap, Value) {
        send(self.world.app.clone(), request).await
    }

    async fn export(&self, who: &Person, asset: Uuid) -> (StatusCode, HeaderMap, Value) {
        self.send(csv(who, asset)).await
    }

    /// The export of `who` on a task of its own.
    fn start(&self, who: &Person, asset: Uuid) -> JoinHandle<(StatusCode, HeaderMap, Value)> {
        tokio::spawn(send(self.world.app.clone(), csv(who, asset)))
    }

    async fn audited(&self, asset: Uuid) -> i64 {
        self.world.count(AUDITED, asset).await
    }

    async fn finish(self) {
        self.world.finish().await;
    }
}

async fn send(app: axum::Router, request: Call) -> (StatusCode, HeaderMap, Value) {
    let res = app.oneshot(request.request()).await.unwrap();
    let (status, headers) = (res.status(), res.headers().clone());
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, headers, body)
}

fn post(who: &Person, asset: &str, body: Value) -> Call {
    let uri = format!("/v1/sheets/{asset}/exports");
    call(who, "POST", uri, Some(body))
}

fn csv(who: &Person, asset: Uuid) -> Call {
    let body = json!({ "format": "csv", "sheetId": "s1" });
    post(who, &asset.to_string(), body)
}

/// Waits for `ready`, which is far under the child's own time.
async fn until(what: &str, ready: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "{what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[track_caller]
fn refused(answer: &(StatusCode, HeaderMap, Value), status: StatusCode, code: &str) {
    let (got, _, body) = answer;
    assert_eq!(
        (*got, body["error"]["code"].as_str()),
        (status, Some(code)),
        "{body}"
    );
}

#[track_caller]
fn field_refused(answer: &(StatusCode, HeaderMap, Value), field: &str) {
    refused(answer, StatusCode::BAD_REQUEST, "invalid_request");
    assert_eq!(
        answer.2["error"]["errors"][0]["field"], field,
        "{}",
        answer.2
    );
}

#[tokio::test]
async fn whoever_may_view_the_sheet_gets_its_csv() {
    let server = Exports::new(2, BIN).await;
    let asset = server.budget().await;
    let (viewer, _) = server.grant(asset, "vera", OrgRole::Member, "viewer").await;
    let (commenter, _) = server
        .grant(asset, "cici", OrgRole::Member, "commenter")
        .await;
    let (guest, _) = server.grant(asset, "gita", OrgRole::Guest, "viewer").await;

    let readers = [&server.world.owner, &viewer, &commenter, &guest];
    for (done, who) in readers.into_iter().enumerate() {
        let (status, headers, body) = server.export(who, asset).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        // The answer holds a download address.
        let cache = headers.get(header::CACHE_CONTROL);
        assert_eq!(
            cache.and_then(|value| value.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(body["format"], "csv", "{body}");
        assert_eq!(body["filename"], "Office budget - January.csv", "{body}");
        assert!(body["url"].as_str().unwrap().contains("X-Amz-Expires=300"));
        assert!(body["urlExpiresAt"].as_str().unwrap().ends_with('Z'));
        assert!(body["id"].as_str().unwrap().parse::<Uuid>().is_ok());

        let puts = server.store.puts();
        assert_eq!(puts.len(), done + 1);
        assert_eq!(std::str::from_utf8(&puts[done].bytes), Ok(BUDGET_CSV));
        assert!(puts[done].disposition.starts_with("attachment"));
        let mine = "SELECT count(*) FROM audit_logs WHERE action = 'workspace.export_created' \
                    AND actor_id = $1";
        assert_eq!(server.world.count(mine, who.id).await, 1);
    }
    assert_eq!(server.audited(asset).await, 4);
    assert_eq!(server.places.active_permits(), 0);
    server.finish().await;
}

#[tokio::test]
async fn without_the_sheet_every_caller_gets_one_404_before_waiting_for_anything() {
    let server = Exports::new(2, BIN).await;
    let asset = server.budget().await;
    let owner = &server.world.owner;
    let colleague = server.world.member("sari").await;
    let outsider = server.world.outsider().await;
    let doc = server.world.asset(owner, "doc", "Notes").await;
    let trashed = server.sheet("Old").await;
    let sql = "UPDATE workspace_assets SET trashed_at = now(), \
               purge_at = now() + interval '30 days' WHERE id = $1";
    assert_eq!(server.world.exec(sql, &[trashed]).await, 1);
    // No place is free, so whoever gets as far as asking for one is told to come back.
    let held: Vec<OfficePermit> = std::iter::from_fn(|| server.places.try_acquire()).collect();
    assert_eq!(held.len(), 2);

    for (who, id) in [
        (&colleague, asset),
        (&outsider, asset),
        (owner, doc),
        (owner, trashed),
        (owner, Uuid::now_v7()),
    ] {
        let answer = server.export(who, id).await;
        refused(&answer, StatusCode::NOT_FOUND, "not_found");
    }
    let full = server.export(owner, asset).await;
    refused(&full, StatusCode::SERVICE_UNAVAILABLE, "unavailable");
    assert!(full.1.contains_key(header::RETRY_AFTER));
    assert!(server.store.puts().is_empty());
    assert_eq!(server.audited(asset).await, 0);

    drop(held);
    let (status, _, body) = server.export(owner, asset).await;
    assert_eq!(status, StatusCode::CREATED, "the turn came back: {body}");
    server.finish().await;
}

#[tokio::test]
async fn a_body_is_judged_before_anything_is_looked_up() {
    let server = Exports::new(2, BIN).await;
    let asset = server.budget().await.to_string();
    let stranger = server.world.member("sari").await;
    let cases = [
        (json!({ "format": "csv" }), "/sheetId"),
        (json!({ "format": "xlsx", "sheetId": "s1" }), "/sheetId"),
        (json!({ "format": "xlsx" }), "/format"),
        (json!({ "format": "pdf", "sheetId": "s1" }), "/format"),
        (json!({ "format": "CSV", "sheetId": "s1" }), "/format"),
    ];
    for who in [&server.world.owner, &stranger] {
        for (body, field) in &cases {
            let answer = server.send(post(who, &asset, body.clone())).await;
            field_refused(&answer, field);
        }
    }
    for body in [
        json!({ "sheetId": "s1" }),
        json!({ "format": "csv", "sheetId": "s1", "range": "A1" }),
        json!(["csv", "s1"]),
    ] {
        let answer = server.send(post(&server.world.owner, &asset, body)).await;
        refused(&answer, StatusCode::BAD_REQUEST, "invalid_request");
    }
    let body = json!({ "format": "csv", "sheetId": "s1" });
    let answer = server.send(post(&server.world.owner, "x", body)).await;
    field_refused(&answer, "/assetId");
    assert!(server.store.puts().is_empty());
    server.finish().await;
}

#[tokio::test]
async fn a_sheet_the_document_does_not_have_is_refused_without_a_child() {
    let (server, gate) = Exports::gated(2).await;
    let asset = server.budget().await.to_string();
    for id in ["s9", "", "S1", "s1\u{0}"] {
        let body = json!({ "format": "csv", "sheetId": id });
        let answer = server.send(post(&server.world.owner, &asset, body)).await;
        field_refused(&answer, "/sheetId");
    }
    assert_eq!(gate.child(), None);
    assert_eq!(server.places.active_permits(), 0);
    server.finish().await;
}

#[tokio::test]
async fn access_lost_while_the_child_runs_is_404_with_no_object_and_no_url() {
    let (server, gate) = Exports::gated(2).await;
    let asset = server.budget().await;
    let (reader, grant) = server.grant(asset, "vera", OrgRole::Member, "viewer").await;

    let exported = server.start(&reader, asset);
    until("the child did not start", || gate.child().is_some()).await;
    let uri = format!("/v1/workspace/assets/{asset}/grants/{grant}");
    let remove = call(&server.world.owner, "DELETE", uri, None);
    server.world.ok(remove, StatusCode::NO_CONTENT).await;
    gate.open();

    let answer = exported.await.unwrap();
    refused(&answer, StatusCode::NOT_FOUND, "not_found");
    assert_eq!(answer.2.get("url"), None);
    assert!(server.store.puts().is_empty());
    assert_eq!(server.audited(asset).await, 0);
    assert_eq!(server.places.active_permits(), 0);
    server.finish().await;
}

#[tokio::test]
async fn one_person_runs_one_export_at_a_time_and_another_person_theirs() {
    let (server, gate) = Exports::gated(2).await;
    let asset = server.budget().await;
    let owner = &server.world.owner;
    let (other, _) = server.grant(asset, "vera", OrgRole::Member, "viewer").await;

    let first = server.start(owner, asset);
    until("the first child did not start", || gate.child().is_some()).await;
    let second = server.export(owner, asset).await;
    refused(&second, StatusCode::TOO_MANY_REQUESTS, "rate_limited");
    assert!(second.1.contains_key(header::RETRY_AFTER));
    let theirs = server.start(&other, asset);
    until("the other person got no place", || {
        server.places.active_permits() == 2
    })
    .await;
    // With every place taken it is still the turn that is named, not the places.
    let third = server.export(owner, asset).await;
    refused(&third, StatusCode::TOO_MANY_REQUESTS, "rate_limited");

    gate.open();
    for export in [first, theirs] {
        let (status, _, body) = export.await.unwrap();
        assert_eq!(status, StatusCode::CREATED, "{body}");
    }
    let (status, _, body) = server.export(owner, asset).await;
    assert_eq!(status, StatusCode::CREATED, "the turn came back: {body}");
    assert_eq!(server.places.active_permits(), 0);
    server.finish().await;
}

#[tokio::test]
async fn the_place_and_the_turn_are_held_from_the_state_to_the_stored_file() {
    let server = Exports::new(2, BIN).await;
    let asset = server.budget().await;
    let owner = &server.world.owner;

    // First while the stored state is read.
    let (mut holder, pid) = server.world.holder().await;
    let lock = "LOCK TABLE crdt_updates IN ACCESS EXCLUSIVE MODE";
    exec(&mut holder, lock, &[]).await;
    server.store.closed.send_replace(true);
    let exported = server.start(owner, asset);
    server.world.blocked_by(pid, &exported).await;
    assert_eq!(server.places.active_permits(), 1);
    let second = server.export(owner, asset).await;
    refused(&second, StatusCode::TOO_MANY_REQUESTS, "rate_limited");
    commit(holder).await;

    // Then while the file is stored.
    until("nothing was stored", || !server.store.puts().is_empty()).await;
    assert_eq!(server.places.active_permits(), 1);
    let second = server.export(owner, asset).await;
    refused(&second, StatusCode::TOO_MANY_REQUESTS, "rate_limited");
    server.store.closed.send_replace(false);

    let (status, _, body) = exported.await.unwrap();
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(server.places.active_permits(), 0);
    server.finish().await;
}

#[tokio::test]
async fn a_caller_that_goes_away_ends_the_child_and_gives_both_back() {
    let (server, gate) = Exports::gated(1).await;
    let asset = server.budget().await;
    let owner = &server.world.owner;

    let exported = server.start(owner, asset);
    until("the child did not start", || gate.child().is_some()).await;
    let child = PathBuf::from("/proc").join(gate.child().unwrap());
    assert!(child.exists());
    assert_eq!(server.places.active_permits(), 1);
    exported.abort();
    assert!(exported.await.unwrap_err().is_cancelled());

    // The turn and the place are the child's until it is gone: the first moment the person may
    // export again is after that.
    let deadline = Instant::now() + Duration::from_secs(10);
    while server.services.begin_export(owner.id).await.is_err() {
        assert!(Instant::now() < deadline, "the turn did not come back");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(!child.exists(), "the turn came back before the child ended");
    assert_eq!(server.places.active_permits(), 0);
    assert!(server.store.puts().is_empty());
    gate.open();
    let (status, _, body) = server.export(owner, asset).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    server.finish().await;
}

#[tokio::test]
async fn a_csv_over_the_cap_is_413() {
    let server = Exports::new(1, BIN).await;
    let asset = server.sheet("Wide").await;
    let cells = 1_700;
    let spec = (1..=cells).fold(SheetSpec::new("s1", cells, 1), |spec, row| {
        spec.cell(&format!("r{row}:c1"), text("=REPT(\"x\",32767)"))
    });
    server.write(asset, &[spec]).await;

    let answer = server.export(&server.world.owner, asset).await;

    refused(&answer, StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large");
    assert!(server.store.puts().is_empty());
    assert_eq!(server.audited(asset).await, 0);
    assert_eq!(server.places.active_permits(), 0);
    server.finish().await;
}

#[tokio::test]
async fn a_child_that_refuses_our_document_is_500_and_a_killed_one_503() {
    for (fate, status, code) in [
        ("exit 65", StatusCode::INTERNAL_SERVER_ERROR, "internal"),
        ("kill -9 $$", StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
    ] {
        let (server, gate) = Exports::gated(1).await;
        let asset = server.budget().await;
        gate.fate(fate);
        gate.open();

        let (answer, log) = logged(server.export(&server.world.owner, asset)).await;

        refused(&answer, status, code);
        assert!(
            !log.contains("Rent") && !log.contains("Office budget"),
            "{log}"
        );
        assert!(server.store.puts().is_empty());
        assert_eq!(server.places.active_permits(), 0);
        server.finish().await;
    }
}
