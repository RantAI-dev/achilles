#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! `seed-dev` on a fresh database writes all six workspace fixture assets. The two team-Space
//! assets are written too: `create_teams` makes the Engineering team and its default Space
//! earlier in the same run. A second run then creates nothing. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`; `scripts/contract.sh` enables it there.

use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::str::FromStr;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, ConnectOptions, PgPool};
use uuid::Uuid;

#[path = "../../achilles-perm/tests/support/db_guard.rs"]
mod db_guard;

use db_guard::{DbGuard, finish_all};

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");

const SOURCE_FIXTURES: &str = "../../apps/web/src/demo/fixtures";

/// The fixed UUIDs of the six workspace fixture assets in `fixtures_workspace.rs`.
const WORKSPACE_ASSET_IDS: [&str; 6] = [
    "7a1e0000-0000-4000-8000-000000000003",
    "7a1e0000-0000-4000-8000-000000000004",
    "7a1e0000-0000-4000-8000-000000000005",
    "7a1e0000-0000-4000-8000-000000000006",
    "7a1e0000-0000-4000-8000-000000000007",
    "7a1e0000-0000-4000-8000-000000000008",
];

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
        finish_all(&mut guard, &admin).await;
        admin.close().await;
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).unwrap()
}

/// Copies the demo fixtures into a throwaway directory. `room-media.json` is left out: it needs
/// the photo files and blob storage, and this test checks the workspace only.
fn copy_fixtures() -> PathBuf {
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join(SOURCE_FIXTURES);
    let dir =
        std::env::temp_dir().join(format!("seed_dev_workspace_pg_{}", Uuid::now_v7().simple()));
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

/// The `created` count of the `seed-dev completed` log line on stderr, across every module.
fn created_on_completion(stderr: &[u8]) -> u64 {
    text(stderr)
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find(|line| line["msg"] == "seed-dev completed")
        .unwrap_or_else(|| panic!("no seed-dev completed line in {}", text(stderr)))["created"]
        .as_u64()
        .expect("the completed line counts what it created")
}

async fn workspace_asset_count(pool: &PgPool) -> i64 {
    let ids: Vec<Uuid> = WORKSPACE_ASSET_IDS
        .iter()
        .map(|id| Uuid::parse_str(id).expect("fixture asset UUID"))
        .collect();
    sqlx::query_scalar("SELECT count(*) FROM workspace_assets WHERE id = ANY($1)")
        .bind(ids)
        .fetch_one(pool)
        .await
        .expect("count the workspace fixture assets")
}

#[tokio::test]
async fn fresh_seed_writes_all_six_workspace_assets_and_a_second_run_creates_nothing() {
    let db = TestDb::new().await;
    let dir = copy_fixtures();
    let dir_str = dir.to_str().expect("temp path").to_owned();
    let migrate = db.run(&["migrate"]);
    assert_eq!(migrate.status.code(), Some(0), "{}", text(&migrate.stderr));

    let first = db.run(&["seed-dev", &dir_str]);
    assert_eq!(first.status.code(), Some(0), "{}", text(&first.stderr));

    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(&db.url())
        .await
        .expect("connect to the test database");
    assert_eq!(
        workspace_asset_count(&pool).await,
        6,
        "a fresh seed writes the team-Space assets as well as the others"
    );

    let second = db.run(&["seed-dev", &dir_str]);
    assert_eq!(second.status.code(), Some(0), "{}", text(&second.stderr));
    assert_eq!(
        created_on_completion(&second.stderr),
        0,
        "a second run finds every fixture and creates nothing: {}",
        text(&second.stderr)
    );
    assert_eq!(workspace_asset_count(&pool).await, 6);

    pool.close().await;
    db.finish().await;
    let _ = std::fs::remove_dir_all(&dir);
}
