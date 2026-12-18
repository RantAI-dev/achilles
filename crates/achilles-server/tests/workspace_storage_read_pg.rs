#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The workspace storage read and the asset `fileSummary` through HTTP, against the real
//! server binary and PostgreSQL: signed out is 401 `unauthenticated`, a guest is 403
//! `permission_denied`, a member reads exactly the four figures with `Cache-Control:
//! no-store`, and list rows carry the file summary for a file and null for a doc while
//! `currentVersion` stays null. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use achilles_auth::{AuthService, AuthSettings, ClientInfo, LogOnly, NewInvite, OrgRole};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use serde_json::Value;
use sqlx::postgres::PgConnectOptions;
use sqlx::{ConnectOptions, PgPool};
use uuid::Uuid;

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");
const WEB_ORIGIN: &str = "http://web.allowed.test";
const PASSWORD: &str = "strong-password-1234";
/// The org Workspace storage limit, passed to the binary as `ACHILLES_WORKSPACE_ORG_QUOTA_BYTES`.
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

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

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
    head: String,
    body: Value,
}

impl Reply {
    fn header(&self, name: &str) -> Option<String> {
        self.head.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            (key.eq_ignore_ascii_case(name)).then(|| value.trim().to_owned())
        })
    }
}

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
    Some(Reply {
        status,
        head: head.to_owned(),
        body,
    })
}

fn get(port: u16, path: &str, cookie: Option<&str>) -> Reply {
    let cookie = cookie.map_or_else(String::new, |c| format!("Cookie: {c}\r\n"));
    send(
        port,
        &format!(
            "GET {path} HTTP/1.1\r\nHost: localhost\r\nOrigin: {WEB_ORIGIN}\r\n\
             {cookie}Connection: close\r\n\r\n"
        ),
    )
    .expect("the server answers the GET")
}

fn auth_service(pool: PgPool) -> Arc<AuthService> {
    Arc::new(AuthService::new(
        pool,
        Arc::new(LogOnly),
        AuthSettings {
            web_origin: WEB_ORIGIN.to_owned(),
            session_ttl: Duration::from_secs(3600),
            session_idle_timeout: Duration::from_secs(1800),
        },
    ))
}

fn client() -> ClientInfo {
    ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: None,
    }
}

struct People {
    org: Uuid,
    owner_cookie: String,
    member_id: Uuid,
    member_cookie: String,
    guest_cookie: String,
}

/// An org whose owner, one member and one guest are signed in.
async fn people(pool: &PgPool) -> People {
    let auth = auth_service(pool.clone());
    let org = Uuid::now_v7();
    let owner_id = Uuid::now_v7();
    let mut tx = pool.begin().await.unwrap();
    let created = create_org_with_owner(
        &mut tx,
        &auth,
        OrgCreation::Bootstrap,
        org,
        "Acme",
        owner_id,
        "owner@acme.test",
        "Owner",
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let token = created.link.rsplit_once("/invite/").unwrap().1.to_owned();
    let session = auth
        .accept_invite(&token, PASSWORD, None, &client())
        .await
        .unwrap();
    let owner_cookie = format!("achilles_session={}", session.token);

    async fn invite(
        pool: &PgPool,
        auth: &AuthService,
        org: Uuid,
        invited_by: Uuid,
        email: &str,
        name: &str,
        role: OrgRole,
    ) -> (Uuid, String) {
        let mut tx = pool.begin().await.unwrap();
        let prepared = auth
            .prepare_invite(
                &mut tx,
                NewInvite {
                    org_id: org,
                    email: email.to_owned(),
                    display_name: name.to_owned(),
                    role,
                    invited_by: Some(invited_by),
                },
            )
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let token = prepared.link.rsplit_once("/invite/").unwrap().1.to_owned();
        let session = auth
            .accept_invite(&token, PASSWORD, None, &client())
            .await
            .unwrap();
        (
            prepared.user_id,
            format!("achilles_session={}", session.token),
        )
    }

    let (member_id, member_cookie) = invite(
        pool,
        &auth,
        org,
        owner_id,
        "member@acme.test",
        "Member",
        OrgRole::Member,
    )
    .await;
    let (_, guest_cookie) = invite(
        pool,
        &auth,
        org,
        owner_id,
        "guest@acme.test",
        "Guest",
        OrgRole::Guest,
    )
    .await;
    People {
        org,
        owner_cookie,
        member_id,
        member_cookie,
        guest_cookie,
    }
}

/// A second org with only its owner signed in, for the isolation check.
async fn other_owner_cookie(pool: &PgPool) -> String {
    let auth = auth_service(pool.clone());
    let mut tx = pool.begin().await.unwrap();
    let created = create_org_with_owner(
        &mut tx,
        &auth,
        OrgCreation::Bootstrap,
        Uuid::now_v7(),
        "Other",
        Uuid::now_v7(),
        "owner@other.test",
        "Other Owner",
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let token = created.link.rsplit_once("/invite/").unwrap().1.to_owned();
    let session = auth
        .accept_invite(&token, PASSWORD, None, &client())
        .await
        .unwrap();
    format!("achilles_session={}", session.token)
}

async fn seed_ledger(pool: &PgPool, org: Uuid, active: i64, trashed: i64, reserved: i64) {
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, active_blob_bytes, trashed_blob_bytes, reserved_bytes) \
         VALUES ($1, $2, $3, $4) \
         ON CONFLICT (org_id) DO UPDATE SET active_blob_bytes = EXCLUDED.active_blob_bytes, \
         trashed_blob_bytes = EXCLUDED.trashed_blob_bytes, reserved_bytes = EXCLUDED.reserved_bytes",
    )
    .bind(org)
    .bind(active)
    .bind(trashed)
    .bind(reserved)
    .execute(pool)
    .await
    .unwrap();
}

async fn ready_blob(pool: &PgPool, org: Uuid, by: Uuid, size: i64, content_type: &str) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, \
          detected_type, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, $5, 'photo.jpg', $6, 'ready', $7, $8, \
          now() + interval '1 hour', now())",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(size)
    .bind(content_type)
    .bind(by)
    .bind(format!("blobs/{org}/{id}"))
    .bind(Some(content_type))
    .execute(pool)
    .await
    .unwrap();
    id
}

/// Seeds a file asset with a current version and a doc in the member's My Drive by plain
/// SQL. Returns `(file_id, version_id, doc_id)`.
async fn seed_assets(pool: &PgPool, org: Uuid, member: Uuid) -> (Uuid, Uuid, Uuid) {
    let file_id = Uuid::now_v7();
    let doc_id = Uuid::now_v7();
    let version_id = Uuid::now_v7();
    let blob = ready_blob(pool, org, member, 200, "image/jpeg").await;
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, 'file', 'photo.jpg', $3), ($4, $2, 'doc', 'Plan', $3)",
    )
    .bind(file_id)
    .bind(org)
    .bind(member)
    .bind(doc_id)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_file_versions (id, org_id, asset_id, version_number, blob_id, created_by) \
         VALUES ($1, $2, $3, 1, $4, $5)",
    )
    .bind(version_id)
    .bind(org)
    .bind(file_id)
    .bind(blob)
    .bind(member)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE workspace_assets SET current_file_version_id = $1 \
         WHERE org_id = $2 AND id = $3",
    )
    .bind(version_id)
    .bind(org)
    .bind(file_id)
    .execute(pool)
    .await
    .unwrap();
    (file_id, version_id, doc_id)
}

#[tokio::test]
async fn storage_read_auth_shape_and_figures() {
    let db = pg::TestDb::new().await;
    let people = people(&db.pool).await;
    let outsider = other_owner_cookie(&db.pool).await;
    let server = start_server(db.db_name());

    let signed_out = get(server.port, "/v1/workspace/storage", None);
    assert_eq!(signed_out.status, 401, "{}", signed_out.body);
    assert_eq!(signed_out.body["error"]["code"], "unauthenticated");

    let guest = get(
        server.port,
        "/v1/workspace/storage",
        Some(&people.guest_cookie),
    );
    assert_eq!(guest.status, 403, "{}", guest.body);
    assert_eq!(guest.body["error"]["code"], "permission_denied");

    let member = get(
        server.port,
        "/v1/workspace/storage",
        Some(&people.member_cookie),
    );
    assert_eq!(member.status, 200, "{}", member.body);
    assert_eq!(member.header("cache-control").as_deref(), Some("no-store"));
    let keys: Vec<&str> = member
        .body
        .as_object()
        .expect("an object")
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        ["usedBytes", "activeBytes", "trashBytes", "limitBytes"]
    );
    assert_eq!(
        member.body,
        serde_json::json!({
            "usedBytes": 0,
            "activeBytes": 0,
            "trashBytes": 0,
            "limitBytes": LIMIT_BYTES,
        })
    );

    let owner = get(
        server.port,
        "/v1/workspace/storage",
        Some(&people.owner_cookie),
    );
    assert_eq!(owner.status, 200, "{}", owner.body);
    assert_eq!(owner.body, member.body);

    seed_ledger(&db.pool, people.org, 100, 40, 17).await;
    let after = get(
        server.port,
        "/v1/workspace/storage",
        Some(&people.member_cookie),
    );
    assert_eq!(
        after.body,
        serde_json::json!({
            "usedBytes": 157,
            "activeBytes": 100,
            "trashBytes": 40,
            "limitBytes": LIMIT_BYTES,
        })
    );

    let outsider = get(server.port, "/v1/workspace/storage", Some(&outsider));
    assert_eq!(
        outsider.body,
        serde_json::json!({
            "usedBytes": 0,
            "activeBytes": 0,
            "trashBytes": 0,
            "limitBytes": LIMIT_BYTES,
        }),
        "another org's ledger does not leak into this read"
    );

    drop(server);
    db.finish().await;
}

#[tokio::test]
async fn list_rows_carry_the_file_summary_and_keep_current_version_null() {
    let db = pg::TestDb::new().await;
    let people = people(&db.pool).await;
    let (file_id, version_id, doc_id) = seed_assets(&db.pool, people.org, people.member_id).await;
    let server = start_server(db.db_name());

    let list = get(
        server.port,
        "/v1/workspace/assets?view=my_drive",
        Some(&people.member_cookie),
    );
    assert_eq!(list.status, 200, "{}", list.body);
    let rows = list.body["data"].as_array().expect("a page");
    let row = |id: Uuid| {
        rows.iter()
            .find(|row| row["id"] == id.to_string())
            .unwrap_or_else(|| panic!("row {id} is listed: {}", list.body))
            .clone()
    };
    let file = row(file_id);
    assert_eq!(
        file["fileSummary"],
        serde_json::json!({
            "sizeBytes": 200,
            "contentType": "image/jpeg",
            "hasThumbnail": false,
        })
    );
    assert_eq!(file["currentVersion"], Value::Null);
    let doc = row(doc_id);
    assert_eq!(doc["fileSummary"], Value::Null);
    assert_eq!(doc["currentVersion"], Value::Null);

    let thumb = ready_blob(&db.pool, people.org, people.member_id, 30, "image/webp").await;
    sqlx::query(
        "UPDATE workspace_file_versions SET thumbnail_blob_id = $1 \
         WHERE org_id = $2 AND id = $3",
    )
    .bind(thumb)
    .bind(people.org)
    .bind(version_id)
    .execute(&db.pool)
    .await
    .unwrap();

    let list = get(
        server.port,
        "/v1/workspace/assets?view=my_drive",
        Some(&people.member_cookie),
    );
    assert_eq!(list.status, 200, "{}", list.body);
    let file = list.body["data"]
        .as_array()
        .expect("a page")
        .iter()
        .find(|row| row["id"] == file_id.to_string())
        .expect("the file row")
        .clone();
    assert_eq!(file["fileSummary"]["hasThumbnail"], true);

    drop(server);
    db.finish().await;
}
