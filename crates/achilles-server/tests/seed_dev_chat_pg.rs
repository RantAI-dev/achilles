#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `seed-dev` chat behaviour against a real PostgreSQL (W1-7 decisions 13 and 29): the outbox
//! marking touches only the rows the seed produced, the chat write set is one transaction that
//! leaves nothing behind on a mid-apply failure, and the transaction never waits on a second
//! pool connection. Needs `--features pg-tests` and `TEST_DATABASE_URL`; `scripts/contract.sh`
//! enables it there.

use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::str::FromStr;
use std::time::Duration;

use achilles_blobs::{ObjectStore, S3ObjectStore};
use achilles_core::s3_config::S3Config;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, PgPool};
use uuid::Uuid;

#[path = "../../achilles-perm/tests/support/db_guard.rs"]
mod db_guard;

use db_guard::{DbGuard, finish_all};

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");

const SOURCE_FIXTURES: &str = "../../apps/web/src/demo/fixtures";

struct TestDb {
    admin: PgPool,
    name: String,
    guard: DbGuard,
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
            .connect_with(options.clone())
            .await
            .expect("connect to TEST_DATABASE_URL");
        let name = format!("achilles_test_{}", Uuid::now_v7().simple());
        // Tracked before the CREATE, so a panic before `finish` still drops the database.
        let mut guard = DbGuard::new(options);
        guard.track(name.clone());
        sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{name}\"")))
            .execute(&admin)
            .await
            .expect("create the test database");
        Self { admin, name, guard }
    }

    fn url(&self) -> String {
        let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL");
        let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
        options.database(&self.name).to_url_lossy().to_string()
    }

    /// Runs the binary with a minimal environment, the way the seed-dev contract suite does.
    fn run(&self, args: &[&str]) -> Output {
        self.run_with_env(args, &[])
    }

    /// `run` plus extra environment variables, for configuration the test wants to pin.
    fn run_with_env(&self, args: &[&str], envs: &[(&str, &str)]) -> Output {
        let mut command = Command::new(BIN);
        command
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_default())
            .env("HOME", "/tmp")
            .env("DATABASE_URL", self.url())
            .env("ACHILLES_WEB_ORIGIN", "http://web.allowed.test")
            .env("ACHILLES_ENV", "development")
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (name, value) in envs {
            command.env(name, value);
        }
        command.output().expect("spawn achilles-server")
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
        let mut guard = self.guard;
        finish_all(&mut guard, &admin).await;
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
        "departments.json",
        "user-groups.json",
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

async fn connect_small(db: &TestDb) -> PgPool {
    PgPoolOptions::new()
        .max_connections(2)
        .connect(&db.url())
        .await
        .expect("connect to the test database")
}

fn parse_chat(dir: &Path) -> serde_json::Value {
    let raw = std::fs::read_to_string(dir.join("chat.json")).expect("read chat.json");
    serde_json::from_str(&raw).expect("parse chat.json")
}

/// `max(0, last_seq - unreadByUser[userId])`, the decision 13 cursor for one member; a missing
/// key means 0 unread, and a conversation's `last_seq` is its fixture message count (seq is
/// contiguous from 1).
fn expected_cursor(chat: &serde_json::Value, conv: &serde_json::Value, member: &str) -> i64 {
    let last_seq = chat["messages"]
        .as_array()
        .expect("messages array")
        .iter()
        .filter(|m| m["conversationId"] == conv["id"])
        .count() as i64;
    let unread = conv["unreadByUser"]
        .get(member)
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    (last_seq - unread).max(0)
}

/// The chat write set is one transaction (W1-7 decision 13): a guard trigger fails the LAST
/// fixture message's insert, after every conversation and every other message is already
/// written inside it, and the failed run must leave no chat row at all. A seed that committed
/// per conversation would keep its earlier rows here. The clean run after dropping the trigger
/// seeds everything and matches the fixture.
#[tokio::test]
async fn failed_seed_rolls_back_every_chat_row_and_clean_run_matches_the_fixture() {
    let db = TestDb::new().await;
    let dir = copy_fixtures();
    let migrate = db.run(&["migrate"]);
    assert_eq!(migrate.status.code(), Some(0), "{}", text(&migrate.stderr));

    let pool = connect_small(&db).await;
    let chat = parse_chat(&dir);
    let last_message_id = Uuid::parse_str(
        chat["messages"]
            .as_array()
            .expect("messages array")
            .last()
            .expect("a fixture message")["id"]
            .as_str()
            .expect("message id"),
    )
    .expect("message id parses");

    sqlx::query(
        "CREATE FUNCTION seed_rollback_guard() RETURNS trigger LANGUAGE plpgsql \
         AS $$ BEGIN RAISE EXCEPTION 'seed-dev chat rollback test'; END; $$",
    )
    .execute(&pool)
    .await
    .expect("create the guard function");
    // The WHEN clause is DDL, so the id goes in as a literal after parsing it as a UUID.
    sqlx::raw_sql(AssertSqlSafe(format!(
        "CREATE TRIGGER seed_rollback_guard BEFORE INSERT ON messages \
         FOR EACH ROW WHEN (NEW.id = '{}') EXECUTE FUNCTION seed_rollback_guard()",
        last_message_id.hyphenated()
    )))
    .execute(&pool)
    .await
    .expect("create the trigger");

    let failed = db.run(&["seed-dev", dir.to_str().expect("temp path")]);
    assert_ne!(
        failed.status.code(),
        Some(0),
        "the guard trigger must fail the seed run: {}",
        text(&failed.stdout)
    );

    let left: (i64, i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT \
            (SELECT count(*) FROM conversations), \
            (SELECT count(*) FROM conversation_members), \
            (SELECT count(*) FROM messages), \
            (SELECT count(*) FROM chat_channel_counters), \
            (SELECT count(*) FROM outbox_events), \
            (SELECT count(*) FROM permission_tuples WHERE object_type = 'conversation')",
    )
    .fetch_one(&pool)
    .await
    .expect("count the rows the failed run left");
    assert_eq!(
        left,
        (0, 0, 0, 0, 0, 0),
        "a failed seed run must leave no chat row behind"
    );

    sqlx::query("DROP TRIGGER seed_rollback_guard ON messages")
        .execute(&pool)
        .await
        .expect("drop the trigger");
    sqlx::query("DROP FUNCTION seed_rollback_guard()")
        .execute(&pool)
        .await
        .expect("drop the guard function");

    let clean = db.run(&["seed-dev", dir.to_str().expect("temp path")]);
    assert_eq!(clean.status.code(), Some(0), "{}", text(&clean.stderr));

    let expected_convs = chat["conversations"]
        .as_array()
        .expect("conversations array")
        .len() as i64;
    let expected_msgs = chat["messages"].as_array().expect("messages array").len() as i64;
    let counts: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM conversations), (SELECT count(*) FROM messages)",
    )
    .fetch_one(&pool)
    .await
    .expect("count the clean run's rows");
    assert_eq!(
        counts,
        (expected_convs, expected_msgs),
        "the clean run seeds the fixture"
    );

    let unpublished: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox_events WHERE status <> 'published'")
            .fetch_one(&pool)
            .await
            .expect("count the unpublished outbox rows");
    assert_eq!(unpublished, 0, "every chat outbox row is published");
    let outbox_total: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox_events")
        .fetch_one(&pool)
        .await
        .expect("count the outbox rows");
    assert_eq!(
        outbox_total,
        expected_convs + expected_msgs,
        "one conversation.created and one message.created per fixture row"
    );

    for conv in chat["conversations"]
        .as_array()
        .expect("conversations array")
    {
        let conv_id = Uuid::parse_str(conv["id"].as_str().expect("conversation id"))
            .expect("conversation id parses");
        for member in conv["memberIds"].as_array().expect("memberIds array") {
            let member_id = member.as_str().expect("member id");
            let user_id = Uuid::parse_str(member_id).expect("member id parses");
            let expected = expected_cursor(&chat, conv, member_id);
            let stored: i64 = sqlx::query_scalar(
                "SELECT last_read_seq FROM conversation_members \
                     WHERE conversation_id = $1 AND user_id = $2",
            )
            .bind(conv_id)
            .bind(user_id)
            .fetch_one(&pool)
            .await
            .expect("the member row");
            assert_eq!(
                stored, expected,
                "conversation {conv_id} member {user_id} cursor"
            );
        }
    }

    pool.close().await;
    let _ = std::fs::remove_dir_all(&dir);
    db.finish().await;
}

/// `ACHILLES_DB_MAX_CONNECTIONS=1` is a valid configuration (decision 29): nothing inside the
/// seed's chat transaction may wait on a second pool connection, so the seed must succeed with
/// only one. Before the fix the in-transaction member and contact reads deadlocked the pool.
#[tokio::test]
async fn seed_succeeds_with_a_single_pool_connection() {
    let db = TestDb::new().await;
    let dir = copy_fixtures();
    let migrate = db.run(&["migrate"]);
    assert_eq!(migrate.status.code(), Some(0), "{}", text(&migrate.stderr));

    let seeded = db.run_with_env(
        &["seed-dev", dir.to_str().expect("temp path")],
        &[("ACHILLES_DB_MAX_CONNECTIONS", "1")],
    );
    assert_eq!(seeded.status.code(), Some(0), "{}", text(&seeded.stderr));

    let pool = connect_small(&db).await;
    let chat = parse_chat(&dir);
    let expected_convs = chat["conversations"]
        .as_array()
        .expect("conversations array")
        .len() as i64;
    let expected_msgs = chat["messages"].as_array().expect("messages array").len() as i64;
    let counts: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM conversations), (SELECT count(*) FROM messages)",
    )
    .fetch_one(&pool)
    .await
    .expect("count the seeded rows");
    assert_eq!(counts, (expected_convs, expected_msgs));

    pool.close().await;
    let _ = std::fs::remove_dir_all(&dir);
    db.finish().await;
}

/// Copies every demo fixture, room photos included, into a throwaway directory.
fn copy_all_fixtures() -> PathBuf {
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join(SOURCE_FIXTURES);
    let dir =
        std::env::temp_dir().join(format!("seed_dev_room_photos_{}", Uuid::now_v7().simple()));
    std::fs::create_dir_all(dir.join("room-media")).expect("create the fixtures copy");
    for entry in std::fs::read_dir(&source).expect("read the fixtures") {
        let entry = entry.expect("fixture entry");
        if entry.file_type().expect("file type").is_file() {
            std::fs::copy(entry.path(), dir.join(entry.file_name())).expect("copy fixture file");
        }
    }
    for entry in std::fs::read_dir(source.join("room-media")).expect("read the room photos") {
        let entry = entry.expect("photo entry");
        std::fs::copy(entry.path(), dir.join("room-media").join(entry.file_name()))
            .expect("copy room photo");
    }
    dir
}

const TEST_S3_VARS: [&str; 4] = [
    "TEST_S3_ENDPOINT",
    "TEST_S3_BUCKET",
    "TEST_S3_ACCESS_KEY_ID",
    "TEST_S3_SECRET_ACCESS_KEY",
];

/// The `TEST_S3_*` variables that are unset or empty, in the order `test_s3_vars` reads them.
fn missing_test_s3_vars() -> Vec<&'static str> {
    TEST_S3_VARS
        .iter()
        .copied()
        .filter(|name| std::env::var(name).map_or(true, |v| v.is_empty()))
        .collect()
}

/// The S3 variables the binary gets, from the TEST_S3_* variables scripts/contract.sh uses.
fn test_s3_vars() -> Vec<(&'static str, String)> {
    let var = |name: &str| {
        std::env::var(name).unwrap_or_else(|_| {
            panic!(
                "{name} must be set for the room photo test; run scripts/check.sh --part contract"
            )
        })
    };
    let endpoint = var(TEST_S3_VARS[0]);
    let bucket = var(TEST_S3_VARS[1]);
    let access_key_id = var(TEST_S3_VARS[2]);
    let secret_access_key = var(TEST_S3_VARS[3]);
    vec![
        ("ACHILLES_S3_ENDPOINT", endpoint.clone()),
        ("ACHILLES_S3_PUBLIC_ENDPOINT", endpoint),
        ("ACHILLES_S3_BUCKET", bucket),
        ("ACHILLES_S3_ACCESS_KEY_ID", access_key_id),
        ("ACHILLES_S3_SECRET_ACCESS_KEY", secret_access_key),
    ]
}

fn test_s3_config() -> S3Config {
    let vars = test_s3_vars();
    let value = |name: &str| {
        vars.iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| value.clone())
            .expect("test S3 variable")
    };
    S3Config {
        endpoint: value("ACHILLES_S3_ENDPOINT"),
        public_endpoint: value("ACHILLES_S3_PUBLIC_ENDPOINT"),
        bucket: value("ACHILLES_S3_BUCKET"),
        region: "us-east-1".to_owned(),
        access_key_id: value("ACHILLES_S3_ACCESS_KEY_ID"),
        secret_access_key: value("ACHILLES_S3_SECRET_ACCESS_KEY"),
        timeout: Duration::from_secs(30),
        upload_ttl: Duration::from_secs(900),
        download_ttl: Duration::from_secs(300),
        max_size_bytes: 26_214_400,
    }
}

/// One `meeting_room_media` row with its blob: id, room, position, blob, status, detected type,
/// declared type, size, sha256 (hex) and storage key.
type RoomMediaRow = (
    String,
    String,
    i32,
    String,
    String,
    Option<String>,
    String,
    i64,
    String,
    String,
);

async fn room_media_rows(pool: &PgPool) -> Vec<RoomMediaRow> {
    sqlx::query_as::<_, RoomMediaRow>(
        "SELECT m.id::text, m.room_id::text, m.position, m.blob_id::text, b.status, \
                b.detected_type, b.content_type, b.size, encode(b.sha256, 'hex'), \
                COALESCE(b.storage_key, '') \
         FROM meeting_room_media m \
         JOIN blobs b ON b.org_id = m.org_id AND b.id = m.blob_id \
         ORDER BY m.room_id, m.position",
    )
    .fetch_all(pool)
    .await
    .expect("read the room photos")
}

fn str_of_item(item: &serde_json::Value, key: &str) -> String {
    item[key].as_str().expect("fixture string").to_owned()
}

/// The `mediaId` of every `calendar.room_media_added` audit row, sorted.
async fn room_media_audit_ids(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT metadata->>'mediaId' FROM audit_logs \
         WHERE action = 'calendar.room_media_added' ORDER BY 1",
    )
    .fetch_all(pool)
    .await
    .expect("read room media audit rows")
}

#[tokio::test]
async fn room_photos_go_through_the_blob_store_and_a_second_run_writes_nothing() {
    let missing = missing_test_s3_vars();
    if !missing.is_empty() {
        // CI (GitHub Actions sets CI=true) must panic on a missing variable, never skip silently.
        let ci = std::env::var("CI").is_ok_and(|v| !v.is_empty() && v != "false");
        if ci {
            panic!(
                "{} must be set for the room photo test; run scripts/check.sh --part contract",
                missing[0]
            );
        }
        eprintln!(
            "skipping room_photos_go_through_the_blob_store_and_a_second_run_writes_nothing: missing {}",
            missing.join(", ")
        );
        return;
    }
    let db = TestDb::new().await;
    let dir = copy_all_fixtures();
    let dir_str = dir.to_str().expect("temp path").to_owned();
    let migrate = db.run(&["migrate"]);
    assert_eq!(migrate.status.code(), Some(0), "{}", text(&migrate.stderr));

    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(&db.url())
        .await
        .expect("connect to the test database");

    // Without blob storage the rest of the seed runs, the photos are skipped, and one warning line
    // says so: no photo row and no blob is written.
    let without_s3 = db.run(&["seed-dev", &dir_str]);
    assert_eq!(
        without_s3.status.code(),
        Some(0),
        "{}",
        text(&without_s3.stderr)
    );
    let warnings: Vec<String> = text(&without_s3.stderr)
        .lines()
        .filter(|line| line.starts_with("seed-dev warning: "))
        .map(str::to_owned)
        .collect();
    assert_eq!(warnings.len(), 1, "{}", text(&without_s3.stderr));
    assert!(
        warnings[0].contains("ACHILLES_S3_ENDPOINT"),
        "{}",
        text(&without_s3.stderr)
    );
    assert!(
        room_media_rows(&pool).await.is_empty(),
        "no photo is attached without blob storage"
    );

    let vars = test_s3_vars();
    let env: Vec<(&str, &str)> = vars
        .iter()
        .map(|(key, value)| (*key, value.as_str()))
        .collect();
    let first = db.run_with_env(&["seed-dev", &dir_str], &env);
    assert_eq!(first.status.code(), Some(0), "{}", text(&first.stderr));

    let raw = std::fs::read_to_string(dir.join("room-media.json")).expect("read room-media.json");
    let fixture: serde_json::Value = serde_json::from_str(&raw).expect("parse room-media.json");
    let mut items: Vec<&serde_json::Value> =
        fixture["items"].as_array().expect("items").iter().collect();
    items.sort_by_key(|item| {
        (
            item["roomId"].as_str().unwrap_or_default().to_owned(),
            item["position"].as_i64(),
        )
    });

    let rows = room_media_rows(&pool).await;
    assert_eq!(rows.len(), items.len(), "one row per fixture photo");
    let store = S3ObjectStore::new(&test_s3_config()).expect("S3 client");
    for (row, item) in rows.iter().zip(&items) {
        let str_of = |key: &str| item[key].as_str().expect("fixture string").to_owned();
        assert_eq!(row.0, str_of("id"));
        assert_eq!(row.1, str_of("roomId"));
        assert_eq!(
            i64::from(row.2),
            item["position"].as_i64().expect("position")
        );
        assert_eq!(row.3, str_of("blobId"));
        assert_eq!(row.4, "ready", "blob {} is ready", row.3);
        assert_eq!(row.5.as_deref(), Some(str_of("contentType").as_str()));
        assert_eq!(row.6, str_of("contentType"));
        assert_eq!(row.7, item["sizeBytes"].as_i64().expect("sizeBytes"));
        assert_eq!(row.8, str_of("sha256"));

        // The stored object is the fixture file: its length and digest are the fixture's.
        let stored = store
            .read_verified(&row.9, 1_000_000)
            .await
            .expect("read the stored photo");
        assert_eq!(stored.length, u64::try_from(row.7).expect("size"));
        assert_eq!(
            hex::encode(stored.sha256),
            row.8,
            "stored bytes match the fixture sha256"
        );
    }

    // Each photo leaves one audit row, written with its row.
    let mut fixture_ids: Vec<String> = items.iter().map(|item| str_of_item(item, "id")).collect();
    fixture_ids.sort();
    let audited = room_media_audit_ids(&pool).await;
    assert_eq!(
        audited, fixture_ids,
        "one calendar.room_media_added row per photo"
    );

    // A second run finds every row and blob in place: no new rows, and no blob re-uploaded.
    let second = db.run_with_env(&["seed-dev", &dir_str], &env);
    assert_eq!(second.status.code(), Some(0), "{}", text(&second.stderr));
    assert_eq!(
        room_media_rows(&pool).await,
        rows,
        "a second run leaves the rows and blobs unchanged"
    );
    assert_eq!(
        room_media_audit_ids(&pool).await,
        fixture_ids,
        "a second run adds no audit row"
    );

    pool.close().await;
    let _ = std::fs::remove_dir_all(&dir);
    db.finish().await;
}
