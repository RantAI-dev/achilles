#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Trash and Restore through HTTP: the two routes answer the asset row with `trashedAt` and
//! `purgeAt`, a second trash answers `409 asset_trashed`, a restore of a live asset answers
//! `409 conflict`, the Trash view lists it, and a rename while trashed answers
//! `409 asset_trashed`. Needs `--features pg-tests` and `TEST_DATABASE_URL`.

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

fn send(port: u16, raw: &str) -> Option<Reply> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).ok()?;
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .ok()?;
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

fn request(port: u16, cookie: &str, method: &str, path: &str, json: Option<&str>) -> Reply {
    let body = json.unwrap_or("");
    let mut raw = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nOrigin: {WEB_ORIGIN}\r\n\
         Cookie: {cookie}\r\n"
    );
    if json.is_some() {
        raw.push_str("Content-Type: application/json\r\n");
    }
    raw.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    ));
    send(port, &raw).expect("the server answers")
}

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

#[tokio::test]
async fn trash_and_restore_over_http() {
    let db = pg::TestDb::new().await;
    let (_org, cookie) = owner_session(&db.pool).await;
    let server = start_server(db.db_name());
    let port = server.port;

    let created = request(
        port,
        &cookie,
        "POST",
        "/v1/workspace/assets",
        Some(r#"{"kind":"base","title":"Disposable"}"#),
    );
    assert_eq!(created.status, 201, "{}", created.body);
    let asset = created.body["id"].as_str().expect("asset id").to_owned();
    assert_eq!(created.body["trashedAt"], Value::Null);

    let trashed = request(
        port,
        &cookie,
        "POST",
        &format!("/v1/workspace/assets/{asset}/trash"),
        None,
    );
    assert_eq!(trashed.status, 200, "{}", trashed.body);
    assert!(trashed.body["trashedAt"].is_string(), "{}", trashed.body);
    assert!(trashed.body["purgeAt"].is_string(), "{}", trashed.body);

    let again = request(
        port,
        &cookie,
        "POST",
        &format!("/v1/workspace/assets/{asset}/trash"),
        None,
    );
    assert_eq!(again.status, 409, "{}", again.body);
    assert_eq!(again.body["error"]["code"], "asset_trashed");

    // The Trash view lists it; a rename while trashed is refused.
    let list = request(
        port,
        &cookie,
        "GET",
        "/v1/workspace/assets?view=trash",
        None,
    );
    assert_eq!(list.status, 200, "{}", list.body);
    let ids: Vec<&str> = list.body["data"]
        .as_array()
        .expect("data array")
        .iter()
        .filter_map(|row| row["id"].as_str())
        .collect();
    assert_eq!(ids, vec![asset.as_str()], "{}", list.body);

    let rename = request(
        port,
        &cookie,
        "PATCH",
        &format!("/v1/workspace/assets/{asset}"),
        Some(r#"{"title":"New name"}"#),
    );
    assert_eq!(rename.status, 409, "{}", rename.body);
    assert_eq!(rename.body["error"]["code"], "asset_trashed");

    let restored = request(
        port,
        &cookie,
        "POST",
        &format!("/v1/workspace/assets/{asset}/restore"),
        None,
    );
    assert_eq!(restored.status, 200, "{}", restored.body);
    assert_eq!(restored.body["trashedAt"], Value::Null);
    assert_eq!(restored.body["purgeAt"], Value::Null);

    let not_trashed = request(
        port,
        &cookie,
        "POST",
        &format!("/v1/workspace/assets/{asset}/restore"),
        None,
    );
    assert_eq!(not_trashed.status, 409, "{}", not_trashed.body);
    assert_eq!(not_trashed.body["error"]["code"], "conflict");

    drop(server);
    db.finish().await;
}
