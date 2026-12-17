#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! W4-2c slice A through HTTP (Behaviour 9 and 11 of the plan): a new Drive doc in an organization at
//! its Workspace storage limit answers `409` with `error.code = "workspace_storage_limit_reached"` and
//! the standard error envelope. The test starts the real server binary, because the quota guard is
//! wired at boot in `serve.rs` and the router has no other way to receive it. Needs
//! `--features pg-tests` and `TEST_DATABASE_URL`. Written by slice A's test author before the build; do
//! not edit to make a test pass.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use serde_json::Value;
use sqlx::postgres::PgConnectOptions;
use sqlx::{ConnectOptions, PgPool};
use uuid::Uuid;

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");
const WEB_ORIGIN: &str = "http://web.allowed.test";
/// The org's Workspace storage limit, passed to the binary as `ACHILLES_WORKSPACE_ORG_QUOTA_BYTES`.
const LIMIT_BYTES: i64 = 1_000_000;

/// A running server binary, killed when the test ends.
struct Server {
    child: Child,
    port: u16,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A port nothing listens on right now. The binary binds it a moment later.
fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

/// Starts the binary on `db_name` with the limit set, and waits until `/health` answers.
fn start_server(db_name: &str) -> Server {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set");
    let database_url = PgConnectOptions::from_str(&url)
        .unwrap()
        .database(db_name)
        .to_url_lossy()
        .to_string();
    let port = free_port();
    let child = Command::new(BIN)
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("DATABASE_URL", database_url)
        .env("ACHILLES_HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("ACHILLES_ENV", "test")
        .env("ACHILLES_WEB_ORIGIN", WEB_ORIGIN)
        .env("ACHILLES_COOKIE_SECURE", "false")
        .env("ACHILLES_SHUTDOWN_TIMEOUT_MS", "5000")
        .env("ACHILLES_MEDIA_PLANE", "noop")
        .env(
            "ACHILLES_WORKSPACE_ORG_QUOTA_BYTES",
            LIMIT_BYTES.to_string(),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut server = Server { child, port };
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(status) = server.child.try_wait().unwrap() {
            let mut stderr = String::new();
            if let Some(mut pipe) = server.child.stderr.take() {
                let _ = pipe.read_to_string(&mut stderr);
            }
            panic!("the server exited at boot ({status}): {stderr}");
        }
        let health = send(
            port,
            "GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        if health.as_ref().is_some_and(|reply| reply.status == 200) {
            return server;
        }
        assert!(
            Instant::now() < deadline,
            "the server did not answer /health"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

struct Reply {
    status: u16,
    body: Value,
}

/// Sends one raw HTTP/1.1 request and reads the reply to its close. `None` when nothing answers.
fn send(port: u16, raw: &str) -> Option<Reply> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    stream.write_all(raw.as_bytes()).ok()?;
    let mut text = String::new();
    stream.read_to_string(&mut text).ok()?;
    let (head, body) = text.split_once("\r\n\r\n")?;
    let status = head
        .lines()
        .next()?
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()?;
    let body = serde_json::from_str(body).unwrap_or(Value::Null);
    Some(Reply { status, body })
}

/// `POST /v1/workspace/assets` with `json`, as the signed-in owner.
fn create_asset(port: u16, cookie: &str, json: &str) -> Reply {
    send(
        port,
        &format!(
            "POST /v1/workspace/assets HTTP/1.1\r\nHost: localhost\r\nOrigin: {WEB_ORIGIN}\r\n\
             Cookie: {cookie}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\
             Connection: close\r\n\r\n{json}",
            json.len()
        ),
    )
    .expect("the server answers the create")
}

/// An organization with one owner who is signed in. Returns the org id and the session cookie.
async fn owner_session(pool: &PgPool) -> (Uuid, String) {
    let auth = Arc::new(AuthService::new(
        pool.clone(),
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ));
    let client = ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    };
    let mut tx = pool.begin().await.unwrap();
    let created = create_org_with_owner(
        &mut tx,
        &auth,
        OrgCreation::Bootstrap,
        Uuid::now_v7(),
        "Acme",
        Uuid::now_v7(),
        "owner@acme.test",
        "Owner",
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let token = created.link.rsplit_once("/invite/").unwrap().1.to_owned();
    let session = auth
        .accept_invite(&token, "strong-password-1234", None, &client)
        .await
        .unwrap();
    (
        session.me.organization.id,
        format!("achilles_session={}", session.token),
    )
}

/// Sets the org's `active_blob_bytes`, the bytes its blobs hold, creating the ledger row if needed.
async fn set_active_bytes(pool: &PgPool, org: Uuid, bytes: i64) {
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, active_blob_bytes) VALUES ($1, $2) \
         ON CONFLICT (org_id) DO UPDATE SET active_blob_bytes = EXCLUDED.active_blob_bytes",
    )
    .bind(org)
    .bind(bytes)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn a_new_doc_in_an_org_at_its_storage_limit_answers_409_with_the_standard_error() {
    let db = pg::TestDb::new().await;
    let (org, cookie) = owner_session(&db.pool).await;
    set_active_bytes(&db.pool, org, LIMIT_BYTES - 1).await;
    let server = start_server(db.db_name());

    // One byte under the limit a doc still fits (Decision 11: refused at used >= limit).
    let below = create_asset(
        server.port,
        &cookie,
        r#"{"kind":"doc","title":"Under the limit"}"#,
    );
    assert_eq!(below.status, 201, "{}", below.body);

    set_active_bytes(&db.pool, org, LIMIT_BYTES).await;
    let at = create_asset(
        server.port,
        &cookie,
        r#"{"kind":"doc","title":"At the limit"}"#,
    );

    assert_eq!(at.status, 409, "{}", at.body);
    assert_eq!(at.body["error"]["code"], "workspace_storage_limit_reached");
    assert!(at.body["error"]["message"].is_string(), "{}", at.body);
    assert!(at.body["error"].get("requestId").is_some(), "{}", at.body);
    assert_eq!(
        at.body.as_object().map(|object| object.len()),
        Some(1),
        "{}",
        at.body
    );

    drop(server);
    db.finish().await;
}

/// `POST /v1/workspace/assets/{id}/duplicate` with an empty body, as the signed-in owner.
fn duplicate_asset(port: u16, cookie: &str, asset_id: &str) -> Reply {
    send(
        port,
        &format!(
            "POST /v1/workspace/assets/{asset_id}/duplicate HTTP/1.1\r\nHost: localhost\r\n\
             Origin: {WEB_ORIGIN}\r\nCookie: {cookie}\r\nContent-Type: application/json\r\n\
             Content-Length: 2\r\nConnection: close\r\n\r\n{{}}"
        ),
    )
    .expect("the server answers the duplicate")
}

/// The org's owner user id, for the `uploaded_by` of a blob row seeded by plain SQL.
async fn owner_user_id(pool: &PgPool, org: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT user_id FROM org_members WHERE org_id = $1 LIMIT 1")
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Writes an already-expired upload reservation of `size` bytes (its blob row included) and adds
/// `size` to the org's `reserved_bytes`, as the quota guard would have.
async fn seed_expired_reservation(pool: &PgPool, org: Uuid, size: i64) {
    let blob = Uuid::now_v7();
    let user = owner_user_id(pool, org).await;
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, \
          storage_key, detected_type, uploaded_at, expires_at) \
         VALUES ($1, $2, $3, $4, 'application/octet-stream', 'expired.bin', $5, 'ready', $6, \
          NULL, now(), now() + interval '1 hour')",
    )
    .bind(blob)
    .bind(org)
    .bind(vec![7_u8; 32])
    .bind(size)
    .bind(user)
    .bind(format!("blobs/{org}/{blob}"))
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() - interval '1 hour')",
    )
    .bind(org)
    .bind(blob)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, $2) \
         ON CONFLICT (org_id) DO UPDATE \
         SET reserved_bytes = workspace_org_storage.reserved_bytes + EXCLUDED.reserved_bytes",
    )
    .bind(org)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
}

async fn reservation_count(pool: &PgPool, org: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM workspace_upload_reservations WHERE org_id = $1")
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The bytes an expired reservation holds in these tests: slack under the limit that only the
/// prune frees, wide enough for any contributor bytes a created doc carries.
const EXPIRED_BYTES: i64 = 100_000;

#[tokio::test]
async fn a_new_doc_succeeds_after_pruning_an_expired_reservation_at_the_limit() {
    let db = pg::TestDb::new().await;
    let (org, cookie) = owner_session(&db.pool).await;
    // At the limit only because of the expired reservation: the first attempt is refused, the
    // prune frees 100_000 bytes, and the retry creates the doc (Behaviour 9).
    set_active_bytes(&db.pool, org, LIMIT_BYTES - EXPIRED_BYTES).await;
    seed_expired_reservation(&db.pool, org, EXPIRED_BYTES).await;
    let server = start_server(db.db_name());

    let created = create_asset(
        server.port,
        &cookie,
        r#"{"kind":"doc","title":"After the prune"}"#,
    );
    assert_eq!(created.status, 201, "{}", created.body);
    assert_eq!(
        reservation_count(&db.pool, org).await,
        0,
        "the expired reservation is gone"
    );

    drop(server);
    db.finish().await;
}

#[tokio::test]
async fn duplicating_a_doc_succeeds_after_pruning_an_expired_reservation_at_the_limit() {
    let db = pg::TestDb::new().await;
    let (org, cookie) = owner_session(&db.pool).await;
    let server = start_server(db.db_name());
    let source = create_asset(
        server.port,
        &cookie,
        r#"{"kind":"doc","title":"Source doc"}"#,
    );
    assert_eq!(source.status, 201, "{}", source.body);
    let source_id = source.body["id"].as_str().expect("the new asset id");

    set_active_bytes(&db.pool, org, LIMIT_BYTES - EXPIRED_BYTES).await;
    seed_expired_reservation(&db.pool, org, EXPIRED_BYTES).await;
    let duplicated = duplicate_asset(server.port, &cookie, source_id);
    assert_eq!(duplicated.status, 201, "{}", duplicated.body);
    assert_eq!(
        reservation_count(&db.pool, org).await,
        0,
        "the expired reservation is gone"
    );

    drop(server);
    db.finish().await;
}

#[tokio::test]
async fn duplicating_a_doc_at_the_limit_answers_409_workspace_storage_limit_reached() {
    let db = pg::TestDb::new().await;
    let (org, cookie) = owner_session(&db.pool).await;
    let server = start_server(db.db_name());
    let source = create_asset(
        server.port,
        &cookie,
        r#"{"kind":"doc","title":"Source doc"}"#,
    );
    assert_eq!(source.status, 201, "{}", source.body);
    let source_id = source.body["id"].as_str().expect("the new asset id");

    // Truly at the limit: nothing expired for a prune to free.
    set_active_bytes(&db.pool, org, LIMIT_BYTES).await;
    let duplicated = duplicate_asset(server.port, &cookie, source_id);
    assert_eq!(duplicated.status, 409, "{}", duplicated.body);
    assert_eq!(
        duplicated.body["error"]["code"],
        "workspace_storage_limit_reached"
    );
    assert!(
        duplicated.body["error"]["message"].is_string(),
        "{}",
        duplicated.body
    );
    assert!(
        duplicated.body["error"].get("requestId").is_some(),
        "{}",
        duplicated.body
    );

    drop(server);
    db.finish().await;
}
