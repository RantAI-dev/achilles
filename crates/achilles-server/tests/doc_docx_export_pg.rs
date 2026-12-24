#![cfg(all(feature = "pg-tests", target_os = "linux"))]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The Word export of a Doc: who gets one, which pictures may be in it, its limits and its
//! failures, through the real child program. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "doc_docx_export_pg/support.rs"]
mod server;
#[path = "doc_from_chat_pg/support.rs"]
mod support;

use std::io::Read;
use std::sync::Arc;
use std::time::Duration;

use achilles_blobs::ExportLimiter;
use achilles_office::OfficeSemaphore;
use axum::http::{HeaderMap, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use server::{ExportServer, Setup};
use support::{Call, DOCS, Person, World, call, comment, id_of};
use tower::ServiceExt;
use uuid::Uuid;
use yrs::types::Attrs;
use yrs::{
    Any, Doc, Text, Transact, Xml, XmlElementPrelim, XmlElementRef, XmlFragment, XmlTextPrelim,
};

const MIB: usize = 1 << 20;
const AUDITED: &str = "SELECT count(*) FROM audit_logs \
     WHERE action = 'workspace.export_created' AND object_id = $1 AND metadata->>'format' = 'docx'";

struct Answer {
    status: StatusCode,
    headers: HeaderMap,
    body: Value,
}

impl Answer {
    fn code(&self) -> &str {
        self.body["error"]["code"].as_str().unwrap_or_default()
    }

    /// The count of one feature in `dropped`, 0 when it is not there.
    fn dropped(&self, feature: &str) -> u64 {
        self.body["dropped"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|entry| entry["feature"] == feature)
            .map_or(0, |entry| entry["count"].as_u64().unwrap())
    }
}

fn request(who: &Person, asset: Uuid) -> Call {
    let body = json!({ "format": "docx" });
    call(who, "POST", format!("{DOCS}/{asset}/exports"), Some(body))
}

async fn export(server: &ExportServer, who: &Person, asset: Uuid) -> Answer {
    export_on(server.app.clone(), who, asset).await
}

async fn export_on(app: axum::Router, who: &Person, asset: Uuid) -> Answer {
    let res = app.oneshot(request(who, asset).request()).await.unwrap();
    let (status, headers) = (res.status(), res.headers().clone());
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    Answer {
        status,
        headers,
        body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    }
}

/// The stored file behind an answer.
fn file(server: &ExportServer, world: &World, answer: &Answer) -> Vec<u8> {
    assert_eq!(answer.status, StatusCode::CREATED, "{}", answer.body);
    let key = format!(
        "exports/{}/{}",
        world.org_id,
        answer.body["id"].as_str().unwrap()
    );
    server.store.object(&key).to_vec()
}

fn parts(file: &[u8]) -> Vec<(String, Vec<u8>)> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(file)).unwrap();
    (0..zip.len())
        .map(|at| {
            let mut entry = zip.by_index(at).unwrap();
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes).unwrap();
            (entry.name().to_owned(), bytes)
        })
        .collect()
}

fn holds(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

fn element(
    txn: &mut yrs::TransactionMut<'_>,
    parent: &impl XmlFragment,
    tag: &str,
) -> XmlElementRef {
    parent.push_back(txn, XmlElementPrelim::empty(tag))
}

fn paragraph(txn: &mut yrs::TransactionMut<'_>, parent: &impl XmlFragment, text: &str) {
    let node = element(txn, parent, "paragraph");
    node.push_back(txn, XmlTextPrelim::new(text));
}

fn picture(txn: &mut yrs::TransactionMut<'_>, parent: &impl XmlFragment, blob: Uuid) {
    let image = element(txn, parent, "image");
    image.insert_attribute(txn, "src", format!("/v1/blobs/{blob}"));
}

/// Writes the content of an asset the way the sync server stores it.
async fn write(
    world: &World,
    asset: Uuid,
    change: impl FnOnce(&mut yrs::TransactionMut<'_>, &yrs::XmlFragmentRef),
) {
    let doc = Doc::new();
    let body = doc.get_or_insert_xml_fragment("default");
    let update = {
        let mut txn = doc.transact_mut();
        change(&mut txn, &body);
        txn.encode_update_v1()
    };
    let store = world.boot.compaction_store();
    store
        .append_updates(world.org_id, asset, 1, &[&update])
        .await
        .unwrap();
}

/// Bytes that start like a PNG and end in a mark of their own.
fn png(mark: &str, size: usize) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
    bytes.resize(size.max(bytes.len() + mark.len()), 0xA7);
    let at = bytes.len() - mark.len();
    bytes[at..].copy_from_slice(mark.as_bytes());
    bytes
}

/// One blob row of an organization, `ready` or still `pending`.
async fn blob_row(world: &World, org: Uuid, id: Uuid, size: usize, status: &str) -> String {
    let ready = status == "ready";
    let key = format!("blobs/{org}/{id}");
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, detected_type, filename, \
         status, uploaded_by, storage_key, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, 'image/png', 'image/png', 'site-plan.png', $5, NULL, $6, \
         now() + interval '1 hour', CASE WHEN $7 THEN now() END)",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(i64::try_from(size).unwrap())
    .bind(status)
    .bind(ready.then_some(&key))
    .bind(ready)
    .execute(&world.pool)
    .await
    .unwrap();
    key
}

async fn register(world: &World, asset: Uuid, blob: Uuid) {
    let sql = "INSERT INTO workspace_asset_images (org_id, asset_id, blob_id, width, height) \
               VALUES ($1, $2, $3, 640, 480)";
    world.exec(sql, &[world.org_id, asset, blob]).await;
}

/// A ready picture of the organization with its object, registered on `asset` when asked.
async fn stored(
    world: &World,
    server: &ExportServer,
    asset: Option<Uuid>,
    bytes: Vec<u8>,
) -> (Uuid, String) {
    let id = Uuid::now_v7();
    let key = blob_row(world, world.org_id, id, bytes.len(), "ready").await;
    server.store.hold(&key, bytes);
    if let Some(asset) = asset {
        register(world, asset, id).await;
    }
    (id, key)
}

/// Shares `asset` of the owner with the person named `name` at `role`, and answers the grant's id.
async fn share(world: &World, asset: Uuid, name: &str, role: &str) -> Uuid {
    let body = json!({ "email": format!("{name}@acme.test"), "role": role });
    let uri = format!("/v1/workspace/assets/{asset}/grants");
    let request = call(&world.owner, "POST", uri, Some(body));
    id_of(&world.ok(request, StatusCode::CREATED).await["id"])
}

async fn a_doc(world: &World, title: &str) -> Uuid {
    let asset = world.asset(&world.owner, "doc", title).await;
    write(world, asset, |txn, body| {
        paragraph(txn, body, "Pour the slab on Monday");
    })
    .await;
    asset
}

#[tokio::test]
async fn a_viewer_and_a_shared_guest_get_the_file_and_everything_hidden_is_the_same_404() {
    let world = World::new().await;
    let server = ExportServer::new(&world, Setup::default());
    let asset = a_doc(&world, "Site report").await;
    let viewer = world.member("sari").await;
    let guest = world.person("dewi", achilles_auth::OrgRole::Guest).await;
    share(&world, asset, "sari", "viewer").await;
    share(&world, asset, "dewi", "viewer").await;
    for reader in [&viewer, &guest] {
        let answer = export(&server, reader, asset).await;
        assert!(file(&server, &world, &answer).starts_with(b"PK"));
        assert_eq!(answer.body["filename"], "Site report.docx");
        assert_eq!(answer.body["format"], "docx");
    }

    let sheet = world.asset(&world.owner, "sheet", "Budget").await;
    let trashed = a_doc(&world, "Old notes").await;
    let uri = format!("/v1/workspace/assets/{trashed}/trash");
    let trash = call(&world.owner, "POST", uri, None);
    assert!(world.send(trash).await.0.is_success());
    let stranger = world.member("budi").await;
    let outsider = world.person("tono", achilles_auth::OrgRole::Guest).await;
    // With every job slot held, a hidden document still answers 404 and not 503: the access
    // check is the first thing done.
    let held = server.semaphore.try_acquire().unwrap();
    for (who, id) in [
        (&stranger, asset),
        (&outsider, asset),
        (&world.owner, sheet),
        (&world.owner, trashed),
        (&world.owner, Uuid::now_v7()),
    ] {
        let answer = export(&server, who, id).await;
        assert_eq!(answer.status, StatusCode::NOT_FOUND, "{}", answer.body);
        assert_eq!(answer.code(), "not_found");
    }
    drop(held);
    assert_eq!(server.store.writes().len(), 2);
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn a_registered_picture_is_in_the_file_and_no_id_of_a_person_or_blob_is() {
    let world = World::new().await;
    let server = ExportServer::new(&world, Setup::default());
    let asset = world.asset(&world.owner, "doc", "Site report").await;
    let bytes = png("the-site-plan", 4096);
    let (blob, key) = stored(&world, &server, Some(asset), bytes.clone()).await;
    let person = Uuid::now_v7();
    write(&world, asset, |txn, body| {
        let line = element(txn, body, "paragraph");
        line.push_back(txn, XmlTextPrelim::new("Owner: "));
        let mention = element(txn, &line, "mention");
        mention.insert_attribute(txn, "id", person.to_string());
        mention.insert_attribute(txn, "label", "Sari");
        picture(txn, body, blob);
    })
    .await;

    let answer = export(&server, &world.owner, asset).await;
    let parts = parts(&file(&server, &world, &answer));

    assert!(answer.body.get("dropped").is_none(), "{}", answer.body);
    let media = parts
        .iter()
        .find(|(name, _)| name == "word/media/image1.png")
        .unwrap();
    assert_eq!(media.1, bytes);
    assert_eq!(server.store.reads(), [key]);
    for (name, part) in &parts {
        for id in [blob, person] {
            assert!(!holds(part, id.to_string().as_bytes()), "{id} in {name}");
        }
    }
    let audits = world.count(AUDITED, asset).await;
    assert_eq!(audits, 1);
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn a_picture_that_is_not_this_docs_stays_out_and_is_counted() {
    let world = World::new().await;
    let server = ExportServer::new(&world, Setup::default());
    let writer = world.member("sari").await;
    let asset = world.asset(&writer, "doc", "Site report").await;

    // Another Doc the writer cannot open, and one they can.
    let closed = world.asset(&world.owner, "doc", "Salaries").await;
    let open = world.asset(&writer, "doc", "Menu").await;
    let (hidden, hidden_key) =
        stored(&world, &server, Some(closed), png("mark-closed-doc", 512)).await;
    let (other, other_key) = stored(&world, &server, Some(open), png("mark-open-doc", 512)).await;
    // Another organization's blob.
    let foreign_org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Globex')")
        .bind(foreign_org)
        .execute(&world.pool)
        .await
        .unwrap();
    let foreign = Uuid::now_v7();
    let foreign_key = blob_row(&world, foreign_org, foreign, 512, "ready").await;
    server
        .store
        .hold(&foreign_key, png("mark-foreign-org", 512));
    // Registered on this Doc once, and removed.
    let (removed, removed_key) =
        stored(&world, &server, Some(asset), png("mark-removed", 512)).await;
    let sql = "DELETE FROM workspace_asset_images WHERE org_id = $1 AND blob_id = $2";
    world.exec(sql, &[world.org_id, removed]).await;
    // Registered on this Doc, but the upload never finished.
    let pending = Uuid::now_v7();
    blob_row(&world, world.org_id, pending, 512, "pending").await;
    register(&world, asset, pending).await;
    let pending_key = format!("blobs/{}/{pending}", world.org_id);
    server.store.hold(&pending_key, png("mark-pending", 512));
    // A registered WebP: a Word file holds no WebP.
    let mut webp = b"RIFF\x00\x01\x00\x00WEBPVP8 ".to_vec();
    webp.extend_from_slice(b"mark-webp");
    let (webp_blob, _) = stored(&world, &server, Some(asset), webp).await;

    write(&world, asset, |txn, body| {
        for blob in [hidden, other, foreign, removed, pending, webp_blob] {
            picture(txn, body, blob);
        }
    })
    .await;

    let answer = export(&server, &writer, asset).await;
    let bytes = file(&server, &world, &answer);

    assert_eq!(answer.dropped("images"), 6, "{}", answer.body);
    for mark in [
        "mark-closed-doc",
        "mark-open-doc",
        "mark-foreign-org",
        "mark-removed",
        "mark-pending",
        "mark-webp",
    ] {
        assert!(!holds(&bytes, mark.as_bytes()), "{mark} is in the file");
    }
    for key in [hidden_key, other_key, foreign_key, removed_key, pending_key] {
        assert!(!server.store.reads().contains(&key), "{key} was read");
    }
    assert!(
        parts(&bytes)
            .iter()
            .all(|(name, _)| !name.starts_with("word/media/"))
    );
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn a_picture_whose_object_is_gone_is_left_out_and_counted() {
    let world = World::new().await;
    let server = ExportServer::new(&world, Setup::default());
    let asset = world.asset(&world.owner, "doc", "Site report").await;
    let (kept, _) = stored(&world, &server, Some(asset), png("mark-kept", 64)).await;
    // Registered and ready, and the store holds nothing under its key.
    let gone = Uuid::now_v7();
    let gone_key = blob_row(&world, world.org_id, gone, 64, "ready").await;
    register(&world, asset, gone).await;
    write(&world, asset, |txn, body| {
        picture(txn, body, gone);
        picture(txn, body, kept);
    })
    .await;

    let answer = export(&server, &world.owner, asset).await;
    let parts = parts(&file(&server, &world, &answer));

    assert_eq!(answer.dropped("images"), 1, "{}", answer.body);
    assert!(server.store.reads().contains(&gone_key));
    let media: Vec<_> = parts
        .iter()
        .filter(|(name, _)| name.starts_with("word/media/"))
        .collect();
    assert_eq!(media.len(), 1);
    assert!(holds(&media[0].1, b"mark-kept"));
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn comments_are_counted_only_for_who_can_read_them() {
    let world = World::new().await;
    let server = ExportServer::new(&world, Setup::default());
    let asset = a_doc(&world, "Site report").await;
    let viewer = world.member("sari").await;
    share(&world, asset, "sari", "viewer").await;
    for _ in 0..2 {
        world
            .ok(comment(&world.owner, asset), StatusCode::CREATED)
            .await;
    }

    let owner = export(&server, &world.owner, asset).await;
    assert_eq!(owner.status, StatusCode::CREATED, "{}", owner.body);
    assert_eq!(owner.dropped("comments"), 2);
    let read_only = export(&server, &viewer, asset).await;
    assert_eq!(read_only.status, StatusCode::CREATED, "{}", read_only.body);
    assert_eq!(read_only.dropped("comments"), 0);
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn an_export_above_25_mib_works() {
    let world = World::new().await;
    let server = ExportServer::new(&world, Setup::default());
    let asset = world.asset(&world.owner, "doc", "Site photos").await;
    let (first, _) = stored(&world, &server, Some(asset), png("first", 14 * MIB)).await;
    let (second, _) = stored(&world, &server, Some(asset), png("second", 14 * MIB)).await;
    write(&world, asset, |txn, body| {
        picture(txn, body, first);
        picture(txn, body, second);
    })
    .await;

    let answer = export(&server, &world.owner, asset).await;
    let bytes = file(&server, &world, &answer);

    assert!(bytes.len() > 28 * MIB, "{}", bytes.len());
    assert!(answer.body.get("dropped").is_none(), "{}", answer.body);
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn pictures_past_100_mib_are_refused_before_one_is_read() {
    let world = World::new().await;
    let server = ExportServer::new(&world, Setup::default());
    let asset = world.asset(&world.owner, "doc", "Site photos").await;
    let mut blobs = Vec::new();
    // The sizes alone: two that pass 100 MiB together, neither alone.
    for _ in 0..2 {
        let id = Uuid::now_v7();
        blob_row(&world, world.org_id, id, 50 * MIB, "ready").await;
        register(&world, asset, id).await;
        blobs.push(id);
    }
    write(&world, asset, |txn, body| {
        for blob in blobs {
            picture(txn, body, blob);
        }
    })
    .await;

    let answer = export(&server, &world.owner, asset).await;

    assert_eq!(
        answer.status,
        StatusCode::PAYLOAD_TOO_LARGE,
        "{}",
        answer.body
    );
    assert_eq!(answer.code(), "payload_too_large");
    assert!(server.store.reads().is_empty());
    assert!(server.store.writes().is_empty());
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn with_no_job_slot_free_the_export_asks_to_retry() {
    let world = World::new().await;
    let slots = OfficeSemaphore::with_wait_timeout(1, Duration::from_millis(50));
    let setup = Setup {
        semaphore: Arc::new(slots),
        ..Setup::default()
    };
    let server = ExportServer::new(&world, setup);
    let asset = a_doc(&world, "Site report").await;
    let held = server.semaphore.try_acquire().unwrap();

    let answer = export(&server, &world.owner, asset).await;

    assert_eq!(
        answer.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{}",
        answer.body
    );
    assert_eq!(answer.code(), "unavailable");
    assert_eq!(answer.headers[header::RETRY_AFTER], "10");
    assert!(server.store.writes().is_empty());
    drop(held);
    let after = export(&server, &world.owner, asset).await;
    assert_eq!(after.status, StatusCode::CREATED, "{}", after.body);
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn the_job_slot_is_held_while_the_pictures_are_read_and_the_file_is_stored() {
    let world = World::new().await;
    let server = ExportServer::new(&world, Setup::default());
    let asset = world.asset(&world.owner, "doc", "Site report").await;
    let (blob, _) = stored(&world, &server, Some(asset), png("plan", 64)).await;
    write(&world, asset, |txn, body| picture(txn, body, blob)).await;
    let free = Arc::new(std::sync::Mutex::new(Vec::new()));
    for hook in [&server.store.during_read, &server.store.during_put] {
        let (slots, free) = (Arc::clone(&server.semaphore), Arc::clone(&free));
        *hook.lock().unwrap() = Some(Box::pin(async move {
            free.lock().unwrap().push(slots.try_acquire().is_some());
        }));
    }

    let answer = export(&server, &world.owner, asset).await;

    assert_eq!(answer.status, StatusCode::CREATED, "{}", answer.body);
    assert_eq!(*free.lock().unwrap(), [false, false]);
    assert!(server.semaphore.try_acquire().is_some());
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn a_person_runs_one_export_at_a_time_and_holds_up_nobody_else() {
    let world = World::new().await;
    // Two job slots, and a short wait so that a second export that got past the rule fails fast.
    let slots = OfficeSemaphore::with_wait_timeout(2, Duration::from_millis(50));
    let setup = Setup {
        semaphore: Arc::new(slots),
        ..Setup::default()
    };
    let server = ExportServer::new(&world, setup);
    let asset = world.asset(&world.owner, "doc", "Site report").await;
    let (blob, _) = stored(&world, &server, Some(asset), png("plan", 64)).await;
    write(&world, asset, |txn, body| picture(txn, body, blob)).await;
    let other = world.member("sari").await;
    share(&world, asset, "sari", "viewer").await;
    let during = Arc::new(std::sync::Mutex::new(None));
    let meanwhile: achilles_blobs::BoxFuture<'static, ()> = {
        let (app, slots, during) = (
            server.app.clone(),
            Arc::clone(&server.semaphore),
            Arc::clone(&during),
        );
        let [owner, other] = [&world.owner, &other].map(|person| Person {
            id: person.id,
            cookie: person.cookie.clone(),
        });
        Box::pin(async move {
            // No slot is free, so only a refusal that asks for none can be a 429.
            let held = slots.try_acquire().unwrap();
            let same = export_on(app.clone(), &owner, asset).await;
            drop(held);
            let another = export_on(app, &other, asset).await;
            *during.lock().unwrap() = Some((same, another));
        })
    };
    *server.store.during_put.lock().unwrap() = Some(meanwhile);

    let first = export(&server, &world.owner, asset).await;
    let after = export(&server, &world.owner, asset).await;

    let (same, another) = during.lock().unwrap().take().unwrap();
    assert_eq!(same.status, StatusCode::TOO_MANY_REQUESTS, "{}", same.body);
    assert_eq!(same.code(), "rate_limited");
    assert_eq!(same.headers[header::RETRY_AFTER], "5");
    assert_eq!(another.status, StatusCode::CREATED, "{}", another.body);
    assert_eq!(first.status, StatusCode::CREATED, "{}", first.body);
    assert_eq!(after.status, StatusCode::CREATED, "{}", after.body);
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn a_dropped_request_gives_the_turn_and_the_slot_back() {
    let world = World::new().await;
    let server = ExportServer::new(&world, Setup::default());
    let asset = world.asset(&world.owner, "doc", "Site report").await;
    let (blob, _) = stored(&world, &server, Some(asset), png("plan", 64)).await;
    write(&world, asset, |txn, body| picture(txn, body, blob)).await;
    let reading = Arc::new(tokio::sync::Notify::new());
    let started = Arc::clone(&reading);
    *server.store.during_read.lock().unwrap() = Some(Box::pin(async move {
        started.notify_one();
        std::future::pending::<()>().await;
    }));

    // The client goes away while the picture is being read.
    tokio::select! {
        _ = export(&server, &world.owner, asset) => panic!("the read never answers"),
        () = reading.notified() => {}
    }
    let again = export(&server, &world.owner, asset).await;

    assert_eq!(again.status, StatusCode::CREATED, "{}", again.body);
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn a_reader_who_loses_access_during_the_work_gets_no_url() {
    let world = World::new().await;
    let server = ExportServer::new(&world, Setup::default());
    let asset = world.asset(&world.owner, "doc", "Site report").await;
    let (blob, _) = stored(&world, &server, Some(asset), png("plan", 64)).await;
    write(&world, asset, |txn, body| picture(txn, body, blob)).await;
    let reader = world.member("sari").await;

    for (during_put, stored_objects) in [(false, 0), (true, 1)] {
        let grant = share(&world, asset, "sari", "viewer").await;
        let (app, owner) = (world.app.clone(), world.owner.cookie.clone());
        let revoke: achilles_blobs::BoxFuture<'static, ()> = Box::pin(async move {
            let who = Person {
                id: Uuid::nil(),
                cookie: owner,
            };
            let uri = format!("/v1/workspace/assets/{asset}/grants/{grant}");
            let res = app
                .oneshot(call(&who, "DELETE", uri, None).request())
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::NO_CONTENT);
        });
        let hook = if during_put {
            &server.store.during_put
        } else {
            &server.store.during_read
        };
        *hook.lock().unwrap() = Some(revoke);

        let answer = export(&server, &reader, asset).await;

        assert_eq!(answer.status, StatusCode::NOT_FOUND, "{}", answer.body);
        assert!(answer.body.get("url").is_none());
        assert_eq!(server.store.writes().len(), stored_objects);
    }
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn past_the_export_limit_the_answer_is_429() {
    let world = World::new().await;
    let setup = Setup {
        limiter: ExportLimiter::with_config(100, Duration::from_secs(600), 1, 10),
        ..Setup::default()
    };
    let server = ExportServer::new(&world, setup);
    let asset = a_doc(&world, "Site report").await;

    let first = export(&server, &world.owner, asset).await;
    let second = export(&server, &world.owner, asset).await;

    assert_eq!(first.status, StatusCode::CREATED, "{}", first.body);
    assert_eq!(
        second.status,
        StatusCode::TOO_MANY_REQUESTS,
        "{}",
        second.body
    );
    assert_eq!(second.code(), "rate_limited");
    assert!(second.headers.contains_key(header::RETRY_AFTER));
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn a_child_that_fails_gives_no_url_and_stores_nothing() {
    let world = World::new().await;
    let setup = Setup {
        program: "/bin/false",
        ..Setup::default()
    };
    let server = ExportServer::new(&world, setup);
    let asset = a_doc(&world, "Site report").await;

    let answer = export(&server, &world.owner, asset).await;

    assert_eq!(
        answer.status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "{}",
        answer.body
    );
    assert_eq!(answer.code(), "internal");
    assert!(server.store.writes().is_empty());
    assert!(server.semaphore.try_acquire().is_some());
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn a_store_that_does_not_answer_is_503() {
    let world = World::new().await;
    let server = ExportServer::new(&world, Setup::default());
    let asset = world.asset(&world.owner, "doc", "Site report").await;
    let (blob, _) = stored(&world, &server, Some(asset), png("plan", 64)).await;
    write(&world, asset, |txn, body| picture(txn, body, blob)).await;

    for refuses_reads in [true, false] {
        *server.store.refuses_reads.lock().unwrap() = refuses_reads;
        *server.store.refuses_puts.lock().unwrap() = !refuses_reads;

        let answer = export(&server, &world.owner, asset).await;

        assert_eq!(
            answer.status,
            StatusCode::SERVICE_UNAVAILABLE,
            "{}",
            answer.body
        );
        assert_eq!(answer.code(), "unavailable");
        assert_eq!(answer.headers[header::RETRY_AFTER], "5");
        assert!(server.store.writes().is_empty());
    }
    server.finish().await;
    world.finish().await;
}

#[tokio::test]
async fn characters_xml_forbids_do_not_break_the_file() {
    let world = World::new().await;
    let server = ExportServer::new(&world, Setup::default());
    let asset = world.asset(&world.owner, "doc", "Site report").await;
    let bad = "a\u{1}b\u{b}c\u{fffe}d";
    write(&world, asset, |txn, body| {
        paragraph(txn, body, bad);
        let linked = element(txn, body, "paragraph");
        let run = linked.push_back(txn, XmlTextPrelim::new(""));
        let href = std::collections::HashMap::from([
            ("href".to_owned(), Any::from("https://example.com/a\u{1}b")),
            ("title".to_owned(), Any::from(bad)),
        ]);
        let mark = Attrs::from([(Arc::from("link"), Any::from(href))]);
        run.insert_with_attributes(txn, 0, "plan", mark);
        let code = element(txn, body, "codeBlock");
        code.insert_attribute(txn, "language", "rust");
        code.push_back(txn, XmlTextPrelim::new(bad));
        let line = element(txn, body, "paragraph");
        let mention = element(txn, &line, "mention");
        mention.insert_attribute(txn, "id", Uuid::now_v7().to_string());
        mention.insert_attribute(txn, "label", bad);
        let image = element(txn, body, "image");
        image.insert_attribute(txn, "src", format!("/v1/blobs/{}", Uuid::now_v7()));
        image.insert_attribute(txn, "alt", bad);
    })
    .await;

    let answer = export(&server, &world.owner, asset).await;

    for (name, part) in parts(&file(&server, &world, &answer)) {
        achilles_office::validate_xml(&part).unwrap_or_else(|e| panic!("{name}: {e}"));
        let text = std::str::from_utf8(&part).unwrap();
        // The characters of XML 1.0: a reader refuses the file for any other.
        let allowed = |c| matches!(c, '\t' | '\n' | '\r' | ' '..='\u{d7ff}' | '\u{e000}'..='\u{fffd}' | '\u{10000}'..);
        assert!(text.chars().all(allowed), "{name}");
    }
    server.finish().await;
    world.finish().await;
}
