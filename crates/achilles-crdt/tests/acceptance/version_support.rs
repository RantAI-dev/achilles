//! Fixtures of the version history modules: a document with an actor, a guard double that can write
//! between the read phase and the head lock, and plain SQL readers of the version columns. Written
//! before the build; do not edit to make a test pass.

use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_crdt::{
    BoxFuture, CrdtConfig, CrdtStore, INITIAL_GENERATION, RestoreOutcome, Restored, Version,
    VersionChange, VersionDenied, VersionError, VersionGuard, VersionScope,
};
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::compaction_support::{self, body_text, replay};
use crate::support::{self, TestDb};

/// One document with its organization, the member who acts on it and a store.
pub struct Doc {
    pub db: TestDb,
    pub org: Uuid,
    pub actor: Uuid,
    pub asset: Uuid,
    pub store: CrdtStore,
}

impl Doc {
    /// A `doc` asset nobody edited yet: it has no head.
    pub async fn new() -> Self {
        let db = TestDb::new().await;
        let org = support::org(&db.pool).await;
        let actor = support::member(&db.pool, org).await;
        let asset = support::asset(&db.pool, org, actor, "doc").await;
        let store = patient(compaction_support::store(&db.pool));
        Self {
            db,
            org,
            actor,
            asset,
            store,
        }
    }

    pub fn pool(&self) -> &PgPool {
        &self.db.pool
    }

    /// The scope of a call by the document's own member.
    pub fn scope(&self) -> VersionScope {
        VersionScope {
            org_id: self.org,
            asset_id: self.asset,
            actor_id: self.actor,
        }
    }

    /// Appends `updates` at the first generation.
    pub async fn write(&self, updates: &[Vec<u8>]) {
        compaction_support::append(
            &self.store,
            self.org,
            self.asset,
            INITIAL_GENERATION,
            updates,
        )
        .await;
    }

    /// Names the live state with a guard that allows everything.
    pub async fn name(&self, name: &str) -> Version {
        self.store
            .name_live_state(&self.scope(), name, &Allow::default())
            .await
            .unwrap()
    }

    /// The text `body` of the live state.
    pub async fn text(&self) -> String {
        body_text(&replay(
            &self.store.load_state(self.org, self.asset).await.unwrap(),
        ))
    }
}

/// `store` with time enough under the head lock, for the tests that are not about that limit: a busy
/// machine must not end their restores.
pub fn patient(store: CrdtStore) -> CrdtStore {
    store.with_config(CrdtConfig {
        restore_lock_limit: Duration::from_secs(30),
        ..CrdtConfig::default()
    })
}

/// A guard that allows every call and records what it was told.
#[derive(Default)]
pub struct Allow {
    pub checks: AtomicUsize,
    pub changes: Mutex<Vec<VersionChange>>,
}

impl VersionGuard for Allow {
    fn check<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
    ) -> BoxFuture<'a, Result<(), VersionDenied>> {
        self.checks.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }

    fn record<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        change: &'a VersionChange,
    ) -> BoxFuture<'a, Result<(), VersionDenied>> {
        self.changes.lock().unwrap().push(change.clone());
        Box::pin(async { Ok(()) })
    }
}

/// A guard whose first `times` checks run `write` before they allow the call. The check runs after the
/// read phase and before the head lock, so the write lands exactly between the two.
pub struct Between<F> {
    pub times: usize,
    pub write: F,
    pub inner: Allow,
}

impl<F> Between<F> {
    pub fn new(times: usize, write: F) -> Self {
        Self {
            times,
            write,
            inner: Allow::default(),
        }
    }
}

impl<F> VersionGuard for Between<F>
where
    F: Fn(usize) -> BoxFuture<'static, ()> + Send + Sync,
{
    fn check<'a>(&'a self, conn: &'a mut PgConnection) -> BoxFuture<'a, Result<(), VersionDenied>> {
        Box::pin(async move {
            let attempt = self.inner.checks.load(Ordering::SeqCst);
            if attempt < self.times {
                (self.write)(attempt).await;
            }
            self.inner.check(conn).await
        })
    }

    fn record<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        change: &'a VersionChange,
    ) -> BoxFuture<'a, Result<(), VersionDenied>> {
        self.inner.record(conn, change)
    }
}

/// A guard that refuses every call, or fails to write the audit row.
pub struct Refuse {
    pub at_record: bool,
}

impl VersionGuard for Refuse {
    fn check<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
    ) -> BoxFuture<'a, Result<(), VersionDenied>> {
        let allowed = self.at_record;
        Box::pin(async move {
            if allowed {
                Ok(())
            } else {
                Err(VersionDenied::Forbidden)
            }
        })
    }

    fn record<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _change: &'a VersionChange,
    ) -> BoxFuture<'a, Result<(), VersionDenied>> {
        Box::pin(async { Err(VersionDenied::Failed("the audit row failed".into())) })
    }
}

/// The version columns of one snapshot.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct Bookkeeping {
    pub kind: String,
    pub superseded: bool,
    pub pins_incomplete: bool,
    pub named_by: Option<Uuid>,
}

pub async fn bookkeeping(pool: &PgPool, snapshot: Uuid) -> Bookkeeping {
    sqlx::query_as(
        "SELECT kind, superseded_at IS NOT NULL AS superseded, \
         repin_at IS NOT NULL AS pins_incomplete, named_by \
         FROM crdt_snapshots WHERE id = $1",
    )
    .bind(snapshot)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// The result of a restore that must have succeeded.
pub fn restored(outcome: RestoreOutcome) -> Restored {
    match outcome {
        RestoreOutcome::Settled(Ok(done)) => done,
        other => panic!("the restore did not succeed: {other:?}"),
    }
}

/// The error of a restore that must have been refused before a commit.
pub fn refused(outcome: RestoreOutcome) -> VersionError {
    match outcome {
        RestoreOutcome::Refused(err) => err,
        other => panic!("the restore was not refused: {other:?}"),
    }
}

/// A pool whose connections pass through a relay. Once cut, what PostgreSQL answers is thrown away,
/// as when the network drops it, and the connection stays open.
pub struct Relay {
    pub pool: PgPool,
    is_cut: Arc<AtomicBool>,
}

impl Relay {
    pub async fn start(pool: &PgPool) -> Self {
        let options = pool.connect_options();
        let server = (options.get_host().to_owned(), options.get_port());
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let is_cut = Arc::new(AtomicBool::new(false));
        std::thread::spawn({
            let is_cut = is_cut.clone();
            move || {
                for client in listener.incoming() {
                    let client = client.unwrap();
                    let server = TcpStream::connect(&server).unwrap();
                    pass(
                        client.try_clone().unwrap(),
                        server.try_clone().unwrap(),
                        None,
                    );
                    pass(server, client, Some(is_cut.clone()));
                }
            }
        });
        let pool = PgPoolOptions::new()
            .max_connections(2)
            .connect_with((*options).clone().host("127.0.0.1").port(port))
            .await
            .unwrap();
        Self { pool, is_cut }
    }

    pub fn cut(&self) {
        self.is_cut.store(true, Ordering::SeqCst);
    }
}

/// Copies `from` to `to` on a thread until one of them ends, then ends the other.
fn pass(mut from: TcpStream, mut to: TcpStream, is_cut: Option<Arc<AtomicBool>>) {
    std::thread::spawn(move || {
        let mut buffer = [0_u8; 16 * 1024];
        while let Ok(count @ 1..) = from.read(&mut buffer) {
            let is_dropped = is_cut
                .as_ref()
                .is_some_and(|is_cut| is_cut.load(Ordering::SeqCst));
            if !is_dropped && to.write_all(&buffer[..count]).is_err() {
                break;
            }
        }
        let _ = to.shutdown(Shutdown::Both);
    });
}
