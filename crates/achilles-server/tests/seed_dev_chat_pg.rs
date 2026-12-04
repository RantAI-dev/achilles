#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `seed-dev` chat behaviour against a real PostgreSQL (W1-7 decision 13): the outbox marking
//! touches only the rows the seed produced, never a live user's pending or failed row. Needs
//! `--features pg-tests` and `TEST_DATABASE_URL`; `scripts/contract.sh` enables it there.

use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::str::FromStr;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, PgPool};
use uuid::Uuid;

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");

const SOURCE_FIXTURES: &str = "../../apps/web/src/demo/fixtures";

struct TestDb {
    admin: PgPool,
    name: String,
}

impl TestDb {
    /// Creates an empty database next to `TEST_DATABASE_URL`; the binary's `migrate` subcommand
    /// applies the schema, the way the contract suite drives it.
    async fn new() -> Self {
        let url = std::env::var("TEST_DATABASE_URL").expect(
            "TEST_DATABASE_URL must be set for the pg-tests feature; run scripts/check.sh --part contract",
        );
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .expect("connect to TEST_DATABASE_URL");
        let name = format!("achilles_test_{}", Uuid::now_v7().simple());
        sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
            .execute(&admin)
            .await
            .expect("create the test database");
        Self { admin, name }
    }

    fn url(&self) -> String {
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        options.database(&self.name).to_url_lossy().to_string()
    }

    /// Runs the binary with a minimal environment, the way the seed-dev contract suite does.
    fn run(&self, args: &[&str]) -> Output {
        Command::new(BIN)
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_default())
            .env("HOME", "/tmp")
            .env("DATABASE_URL", self.url())
            .env("ACHILLES_WEB_ORIGIN", "http://web.allowed.test")
            .env("ACHILLES_ENV", "development")
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .expect("spawn achilles-server")
    }

    async fn finish(self) {
        self.admin.close().await;
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .expect("reconnect to TEST_DATABASE_URL");
        sqlx::raw_sql(AssertSqlSafe(format!(
            "DROP DATABASE IF EXISTS \"{}\" WITH (FORCE)",
            self.name
        )))
        .execute(&admin)
        .await
        .expect("drop the test database");
        admin.close().await;
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).unwrap()
}

/// Copies the demo fixtures into a throwaway directory the test can edit.
fn copy_fixtures() -> PathBuf {
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join(SOURCE_FIXTURES);
    let dir = std::env::temp_dir().join(format!("seed_dev_chat_pg_{}", Uuid::now_v7().simple()));
    std::fs::create_dir(&dir).expect("create the fixtures copy");
    for file in [
        "org.json",
        "users.json",
        "teams.json",
        "external.json",
        "chat.json",
    ] {
        std::fs::copy(source.join(file), dir.join(file)).expect("copy fixture file");
    }
    dir
}

fn first_channel_id(chat: &serde_json::Value) -> String {
    chat["conversations"]
        .as_array()
        .expect("conversations array")
        .iter()
        .find(|conv| conv["kind"] == "channel")
        .expect("a channel conversation")["id"]
        .as_str()
        .expect("conversation id")
        .to_owned()
}

#[tokio::test]
async fn second_seed_never_touches_live_outbox_rows() {
    let db = TestDb::new().await;
    let dir = copy_fixtures();
    let migrate = db.run(&["migrate"]);
    assert_eq!(migrate.status.code(), Some(0), "{}", text(&migrate.stderr));

    let first = db.run(&["seed-dev", dir.to_str().expect("temp path")]);
    assert_eq!(first.status.code(), Some(0), "{}", text(&first.stderr));

    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(&db.url())
        .await
        .expect("connect to the test database");

    let raw_chat = std::fs::read_to_string(dir.join("chat.json")).expect("read chat.json");
    let mut chat: serde_json::Value = serde_json::from_str(&raw_chat).expect("parse chat.json");
    let channel_id = first_channel_id(&chat);

    // A live user's rows the seed never wrote: one pending, one failed.
    let live_pending = Uuid::now_v7();
    let live_failed = Uuid::now_v7();
    for (id, status) in [(live_pending, "pending"), (live_failed, "failed")] {
        sqlx::query(
            "INSERT INTO outbox_events \
             (id, org_id, event_type, aggregate_type, aggregate_id, payload, status) \
             VALUES ($1, (SELECT org_id FROM conversations WHERE id = $2), \
                     'message.created', 'conversation', $2, '{}'::jsonb, $3)",
        )
        .bind(id)
        .bind(Uuid::parse_str(&channel_id).expect("channel id"))
        .bind(status)
        .execute(&pool)
        .await
        .expect("insert the live outbox row");
    }

    // The second run's fixture gains one message for that conversation.
    let new_msg_id = Uuid::now_v7();
    let sender = chat["conversations"]
        .as_array()
        .expect("conversations array")
        .iter()
        .find(|conv| conv["id"] == serde_json::Value::String(channel_id.clone()))
        .expect("the channel")["createdBy"]
        .as_str()
        .expect("createdBy")
        .to_owned();
    chat["messages"]
        .as_array_mut()
        .expect("messages array")
        .push(serde_json::json!({
            "id": new_msg_id.to_string(),
            "conversationId": channel_id,
            "senderId": sender,
            "body": "Live outbox rows must keep their status.",
        }));
    std::fs::write(
        dir.join("chat.json"),
        serde_json::to_string_pretty(&chat).expect("serialize chat.json"),
    )
    .expect("write chat.json");

    let second = db.run(&["seed-dev", dir.to_str().expect("temp path")]);
    assert_eq!(second.status.code(), Some(0), "{}", text(&second.stderr));

    let seeded: i64 = sqlx::query_scalar("SELECT count(*) FROM messages WHERE id = $1")
        .bind(new_msg_id)
        .fetch_one(&pool)
        .await
        .expect("count the new message");
    assert_eq!(seeded, 1, "the second run wrote the new fixture message");

    let seeded_status: String = sqlx::query_scalar(
        "SELECT status FROM outbox_events \
         WHERE aggregate_id = $1 AND payload->'message'->>'id' = $2",
    )
    .bind(Uuid::parse_str(&channel_id).expect("channel id"))
    .bind(new_msg_id.to_string())
    .fetch_one(&pool)
    .await
    .expect("the new message's outbox row");
    assert_eq!(seeded_status, "published", "the seed row is published");

    for (id, expected) in [(live_pending, "pending"), (live_failed, "failed")] {
        let status: String = sqlx::query_scalar("SELECT status FROM outbox_events WHERE id = $1")
            .bind(id)
            .fetch_one(&pool)
            .await
            .expect("the live row");
        assert_eq!(status, expected, "live row {id} keeps its status");
    }

    pool.close().await;
    let _ = std::fs::remove_dir_all(&dir);
    db.finish().await;
}
