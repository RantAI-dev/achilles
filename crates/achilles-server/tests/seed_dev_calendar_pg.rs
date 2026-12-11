#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `seed-dev` writes the fixture's recurring "Leadership weekly sync" through the calendar
//! service, and the service lists it back: the Monday occurrences, and the 2026-12-21 occurrence
//! moved to 13:00 by an exception. Needs `--features pg-tests` and `TEST_DATABASE_URL`;
//! `scripts/contract.sh` enables it there. The demo transport asserts the same rows in
//! apps/web/src/demo/__tests__/calendarSeedRecurring.test.ts.

use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::str::FromStr;

use achilles_auth::OrgRole;
use achilles_calendar::{Caller, EventService, ListEventsQuery};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, PgPool};
use uuid::Uuid;

#[path = "../../achilles-perm/tests/support/db_guard.rs"]
mod db_guard;

use db_guard::DbGuard;

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");

const SOURCE_FIXTURES: &str = "../../apps/web/src/demo/fixtures";

struct TestDb {
    admin: PgPool,
    name: String,
    guard: DbGuard,
}

impl TestDb {
    /// Creates an empty database next to `TEST_DATABASE_URL`; the binary's `migrate` subcommand
    /// applies the schema.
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
        let mut guard = self.guard;
        let failures = guard.drop_all(&admin).await;
        guard.disarm();
        admin.close().await;
        assert!(
            failures.is_empty(),
            "drop the test database {}: {failures:?}",
            self.name
        );
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).unwrap()
}

/// Copies the demo fixtures into a throwaway directory. `room-media.json` is left out: it needs
/// the photo files and blob storage, and this test checks the calendar only.
fn copy_fixtures() -> PathBuf {
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join(SOURCE_FIXTURES);
    let dir =
        std::env::temp_dir().join(format!("seed_dev_calendar_pg_{}", Uuid::now_v7().simple()));
    std::fs::create_dir(&dir).expect("create the fixtures copy");
    for entry in std::fs::read_dir(&source).expect("read the fixtures") {
        let entry = entry.expect("fixture entry");
        if entry.file_type().expect("file type").is_file() && entry.file_name() != "room-media.json"
        {
            std::fs::copy(entry.path(), dir.join(entry.file_name())).expect("copy fixture file");
        }
    }
    dir
}

fn fixture_id(file: &str) -> Uuid {
    let raw = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join(SOURCE_FIXTURES)
            .join(file),
    )
    .expect("read fixture");
    let json: serde_json::Value = serde_json::from_str(&raw).expect("parse fixture");
    Uuid::parse_str(json["id"].as_str().expect("fixture id")).expect("fixture id is a UUID")
}

#[tokio::test]
async fn seeded_weekly_sync_lists_its_monday_occurrences_and_the_moved_one() {
    let db = TestDb::new().await;
    let dir = copy_fixtures();
    let migrate = db.run(&["migrate"]);
    assert_eq!(migrate.status.code(), Some(0), "{}", text(&migrate.stderr));

    let seed = db.run(&["seed-dev", dir.to_str().expect("temp path")]);
    assert_eq!(seed.status.code(), Some(0), "{}", text(&seed.stderr));

    // A second run finds the series and its exception and writes nothing new.
    let again = db.run(&["seed-dev", dir.to_str().expect("temp path")]);
    assert_eq!(again.status.code(), Some(0), "{}", text(&again.stderr));

    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(&db.url())
        .await
        .expect("connect to the test database");
    let service = EventService::new(pool.clone());

    // Alex Morgan is the org owner and an attendee of the series.
    let caller = Caller {
        user_id: Uuid::parse_str("94bcde57-5863-5a56-8dac-48bc39c90cef").expect("alex id"),
        org_id: fixture_id("org.json"),
        role: OrgRole::Owner,
        request_id: None,
    };
    let query = ListEventsQuery::parse(
        Some("2026-12-07T00:00:00Z"),
        Some("2026-12-30T00:00:00Z"),
        None,
        None,
    )
    .expect("the window parses");
    let page = service.list(&caller, query).await.expect("list events");

    let mut rows: Vec<(String, String, String)> = page
        .data
        .iter()
        .filter(|e| e.title.starts_with("Leadership weekly sync"))
        .map(|e| (e.start_at.clone(), e.end_at.clone(), e.title.clone()))
        .collect();
    rows.sort();

    assert_eq!(
        rows,
        vec![
            (
                "2026-12-07T02:30:00.000Z".to_owned(),
                "2026-12-07T03:00:00.000Z".to_owned(),
                "Leadership weekly sync".to_owned()
            ),
            (
                "2026-12-14T02:30:00.000Z".to_owned(),
                "2026-12-14T03:00:00.000Z".to_owned(),
                "Leadership weekly sync".to_owned()
            ),
            (
                "2026-12-21T06:00:00.000Z".to_owned(),
                "2026-12-21T06:30:00.000Z".to_owned(),
                "Leadership weekly sync (moved for the release review)".to_owned()
            ),
            (
                "2026-12-28T02:30:00.000Z".to_owned(),
                "2026-12-28T03:00:00.000Z".to_owned(),
                "Leadership weekly sync".to_owned()
            ),
        ]
    );

    pool.close().await;
    db.finish().await;
    let _ = std::fs::remove_dir_all(&dir);
}
