//! PostgreSQL pool and database helpers, the transactional outbox and scheduled jobs.

pub mod jobs;
pub mod outbox;
mod request_tx;
mod retry;

pub use request_tx::{REQUEST_LOCK_TIMEOUT_SECS, begin_request};

use std::future::Future;
use std::pin::Pin;
use std::str::FromStr;
use std::time::Duration;

use achilles_core::config::DbConfig;
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

/// Boxed future so handler traits stay object-safe without `async-trait`.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Errors produced when configuring or pinging the PostgreSQL pool.
#[derive(Debug, thiserror::Error)]
pub enum DbError {
    /// Deliberately unit so parser errors cannot retain credentials from the URL.
    #[error("invalid database URL")]
    InvalidUrl,
    #[error("database query failed: {0}")]
    Query(#[from] sqlx::Error),
    #[error("database migration failed: {0}")]
    Migrate(String),
    #[error("database operation timed out")]
    Timeout,
}

/// Applies the embedded migrations and returns how many it applied.
///
/// The migration files are embedded at compile time (`sqlx::migrate!`), so the binary cannot drift
/// from its schema; `build.rs` re-runs the build whenever `migrations/` changes.
pub async fn migrate(db: &Db) -> Result<usize, DbError> {
    // `Migrator::run` reports success without a count, so count the journal before and after. A
    // missing journal table means nothing has been applied yet.
    let applied_before = applied_migrations(db).await?;
    sqlx::migrate!("../../migrations")
        .run(db.pool())
        .await
        .map_err(|err| DbError::Migrate(err.to_string()))?;
    let applied_after = applied_migrations(db).await?;
    Ok(usize::try_from(applied_after - applied_before).unwrap_or(0))
}

async fn applied_migrations(db: &Db) -> Result<i64, DbError> {
    match sqlx::query_scalar::<_, i64>("SELECT count(*) FROM _sqlx_migrations")
        .fetch_one(db.pool())
        .await
    {
        Ok(count) => Ok(count),
        Err(sqlx::Error::Database(ref err)) if err.code().as_deref() == Some("42P01") => Ok(0),
        Err(err) => Err(DbError::Query(err)),
    }
}

/// Thin wrapper over `sqlx::PgPool` carrying pool acquisition bounds.
#[derive(Clone, Debug)]
pub struct Db {
    pool: PgPool,
    acquire_timeout: Duration,
}

impl Db {
    /// Parses `config.url` and constructs a lazy pool without opening any TCP connection.
    pub fn connect_lazy(config: &DbConfig) -> Result<Self, DbError> {
        let options = PgConnectOptions::from_str(&config.url).map_err(|_| DbError::InvalidUrl)?;
        let pool = PgPoolOptions::new()
            .max_connections(config.max_connections)
            .acquire_timeout(config.acquire_timeout)
            .connect_lazy_with(options);
        Ok(Self {
            pool,
            acquire_timeout: config.acquire_timeout,
        })
    }

    /// Executes `SELECT 1`, bounded by `acquire_timeout` even if the peer never answers.
    pub async fn ping(&self) -> Result<(), DbError> {
        let query = sqlx::query("SELECT 1").execute(&self.pool);
        match tokio::time::timeout(self.acquire_timeout, query).await {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(sqlx::Error::PoolTimedOut)) | Err(_) => Err(DbError::Timeout),
            Ok(Err(err)) => Err(DbError::Query(err)),
        }
    }

    /// Returns the underlying `sqlx::PgPool`.
    #[must_use]
    pub const fn pool(&self) -> &PgPool {
        &self.pool
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[tokio::test]
    async fn timeout_error_never_contains_secrets_and_postgresql_scheme_parses() {
        let err = DbError::Timeout;
        assert_eq!(err.to_string(), "database operation timed out");

        let cfg = DbConfig {
            url: "postgresql://u:s3cret-pw@127.0.0.1:5432/db".to_owned(),
            max_connections: 5,
            acquire_timeout: Duration::from_millis(250),
        };
        let db = Db::connect_lazy(&cfg).unwrap();
        assert_eq!(db.pool().size(), 0);
    }

    #[test]
    fn migrate_error_carries_a_message_without_exposing_the_url() {
        let err = DbError::Migrate("version 1 checksum mismatch".to_owned());
        assert!(err.to_string().contains("checksum mismatch"));
        assert!(format!("{err:?}").contains("Migrate"));
    }

    #[test]
    fn the_migrations_are_embedded_at_compile_time() {
        let migrator = sqlx::migrate!("../../migrations");
        let versions: Vec<i64> = migrator.iter().map(|m| m.version).collect();
        // Other tickets add migrations beside this one, so check membership, not the whole list.
        assert!(versions.contains(&20261203100000), "{versions:?}");
    }

    #[test]
    fn no_two_migrations_share_a_version() {
        // Two files with one version each pass on their own branch, and the second insert into
        // _sqlx_migrations then fails on every fresh migrate (scripts/check.sh checks this too).
        let migrator = sqlx::migrate!("../../migrations");
        let mut files: std::collections::BTreeMap<i64, Vec<String>> = Default::default();
        for m in migrator.iter() {
            let name = format!("{}_{}.sql", m.version, m.description.replace(' ', "_"));
            files.entry(m.version).or_default().push(name);
        }
        let clashes: Vec<String> = files
            .into_iter()
            .filter(|(_, names)| names.len() > 1)
            .map(|(version, names)| format!("version {version}: {}", names.join(", ")))
            .collect();
        assert!(
            clashes.is_empty(),
            "two migrations share a version: {clashes:?}"
        );
    }
}
