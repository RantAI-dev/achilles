#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance tests for W1-1 pool behaviour without a PostgreSQL server.
//! Written before the build; do not edit to make them pass.

use std::time::{Duration, Instant};

use achilles_core::config::DbConfig;
use achilles_db::{Db, DbError};
use tokio::net::TcpListener;

const ACQUIRE: Duration = Duration::from_millis(300);

fn config(url: String) -> DbConfig {
    DbConfig {
        url,
        max_connections: 2,
        acquire_timeout: ACQUIRE,
    }
}

/// A port on 127.0.0.1 where nothing listens.
async fn closed_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    listener.local_addr().unwrap().port()
}

#[tokio::test]
async fn connect_lazy_opens_no_connection() {
    let port = closed_port().await;
    let db = Db::connect_lazy(&config(format!(
        "postgres://u:s3cret-pw@127.0.0.1:{port}/db"
    )))
    .unwrap();
    assert_eq!(db.pool().size(), 0);
}

#[tokio::test]
async fn connect_lazy_rejects_an_unparseable_url() {
    let err = Db::connect_lazy(&config(
        "postgres://u:s3cret-pw@127.0.0.1:notaport/db".to_owned(),
    ))
    .err()
    .expect("an unparseable URL is rejected");
    assert!(matches!(err, DbError::InvalidUrl), "{err:?}");
    let shown = format!("{err} {err:?}");
    assert!(!shown.contains("s3cret-pw"), "{shown}");
}

#[tokio::test]
async fn ping_fails_fast_when_nothing_listens() {
    let port = closed_port().await;
    let db = Db::connect_lazy(&config(format!(
        "postgres://u:s3cret-pw@127.0.0.1:{port}/db"
    )))
    .unwrap();
    let started = Instant::now();
    let err = db.ping().await.err().expect("ping must fail");
    assert!(
        started.elapsed() < ACQUIRE + Duration::from_secs(1),
        "took {:?}",
        started.elapsed()
    );
    let shown = format!("{err} {err:?}");
    assert!(!shown.contains("s3cret-pw"), "{shown}");
}

#[tokio::test]
async fn ping_gives_up_when_the_server_never_answers() {
    // Accepts TCP connections and never sends a byte, like a hung database.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let silent = tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((socket, _)) = listener.accept().await {
            held.push(socket);
        }
    });
    let db = Db::connect_lazy(&config(format!(
        "postgres://u:s3cret-pw@127.0.0.1:{port}/db"
    )))
    .unwrap();
    let started = Instant::now();
    let result = db.ping().await;
    assert!(result.is_err(), "ping against a silent server must fail");
    assert!(
        started.elapsed() < ACQUIRE + Duration::from_secs(1),
        "took {:?}",
        started.elapsed()
    );
    silent.abort();
}
