//! PostgreSQL pool and database helpers.

use std::str::FromStr;
use std::time::Duration;

use achilles_core::config::DbConfig;
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

/// Errors produced when configuring or pinging the PostgreSQL pool.
#[derive(Debug, thiserror::Error)]
pub enum DbError {
    /// Deliberately unit so parser errors cannot retain credentials from the URL.
    #[error("invalid database URL")]
    InvalidUrl,
    #[error("database query failed: {0}")]
    Query(#[from] sqlx::Error),
    #[error("database operation timed out")]
    Timeout,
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
}
