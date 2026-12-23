//! Fixtures of the thinning modules: documents with superseded versions of a chosen age, and legal
//! hold doubles that run code between the steps of a pass. Written before the build; do not edit to
//! make a test pass.

use std::collections::{BTreeSet, HashMap};
use std::sync::Mutex;
use std::time::Duration;

use achilles_core::workspace_hooks::{LegalHoldGuard, NoopLegalHoldGuard, StorageHookError};
use achilles_crdt::{
    BoxFuture, ThinningLimits, ThinningOutcome, ThinningReport, run_version_thinning_once,
};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::support::{self, HeadSeed, Snap};

/// The live state of `asset`: a head on a checkpoint of its own. Returns that checkpoint.
pub async fn live(pool: &PgPool, org: Uuid, asset: Uuid) -> Uuid {
    let current = support::insert_snapshot(pool, &Snap::new(org, asset, "checkpoint", 4)).await;
    support::insert_payload(pool, org, asset, current, b"live").await;
    let seed = HeadSeed {
        current: Some(current),
        ..HeadSeed::empty()
    };
    support::insert_head(pool, org, asset, seed).await;
    current
}

/// Moves the moment `version` stopped being the live state to `hour` o'clock UTC, `days` days ago.
pub async fn supersede_at(pool: &PgPool, version: Uuid, days: i32, hour: i32) {
    let moved = sqlx::query(
        "UPDATE crdt_snapshots SET superseded_at = (date_trunc('day', now() AT TIME ZONE 'UTC') \
         - make_interval(days => $2) + make_interval(hours => $3)) AT TIME ZONE 'UTC' WHERE id = $1",
    )
    .bind(version)
    .bind(days)
    .bind(hour)
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(moved.rows_affected(), 1);
}

/// A superseded version from `snap`, `hour` o'clock UTC, `days` days ago.
pub async fn insert_superseded(pool: &PgPool, snap: &Snap<'_>, days: i32, hour: i32) -> Uuid {
    let id = support::insert_snapshot(pool, snap).await;
    support::insert_payload(pool, snap.org, snap.asset, id, b"past").await;
    supersede_at(pool, id, days, hour).await;
    id
}

/// `count` superseded checkpoints of one UTC day five days ago, oldest first. Only the last one stays.
pub async fn one_day(pool: &PgPool, org: Uuid, asset: Uuid, count: i32) -> Vec<Uuid> {
    let mut ids = Vec::new();
    for hour in 0..count {
        assert!(hour < 24, "one day");
        let snap = Snap::new(org, asset, "checkpoint", 4);
        ids.push(insert_superseded(pool, &snap, 5, hour).await);
    }
    ids
}

/// The usual limits, but time enough under the locks for a test that is not about time.
pub fn patient_limits() -> ThinningLimits {
    ThinningLimits {
        lock_limit: Duration::from_secs(30),
        ..ThinningLimits::default()
    }
}

/// One pass with nothing held and [`patient_limits`].
pub async fn thin(pool: &PgPool) -> ThinningReport {
    finished(thin_with(pool, &NoopLegalHoldGuard).await)
}

pub async fn thin_with(pool: &PgPool, hold: &dyn LegalHoldGuard<PgConnection>) -> ThinningOutcome {
    run_version_thinning_once(pool, hold, &patient_limits(), None)
        .await
        .unwrap()
}

/// The report of a pass that must have gone through all documents.
pub fn finished(outcome: ThinningOutcome) -> ThinningReport {
    match outcome {
        ThinningOutcome::Finished(report) => report,
        other => panic!("the pass did not finish: {other:?}"),
    }
}

/// The snapshots of `asset` that are still there.
pub async fn left(pool: &PgPool, asset: Uuid) -> BTreeSet<Uuid> {
    let ids: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM crdt_snapshots WHERE asset_id = $1")
        .bind(asset)
        .fetch_all(pool)
        .await
        .unwrap();
    ids.into_iter().collect()
}

/// The blob ids of the `blob.reclaim` jobs of `org`, in the order they were written.
pub async fn reclaim_jobs(pool: &PgPool, org: Uuid) -> Vec<Uuid> {
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT payload->>'blobId' FROM scheduled_jobs \
         WHERE org_id = $1 AND kind = 'blob.reclaim' ORDER BY id",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap();
    ids.iter().map(|id| id.parse().unwrap()).collect()
}

/// When a [`Hold`] double acts. A pass asks about a document once while it looks for work, and once
/// more in every transaction that deletes, under the lock of the asset.
pub const LOOKING: usize = 1;
pub const DELETING: usize = 2;

type Act = Box<dyn Fn() -> BoxFuture<'static, ()> + Send + Sync>;

/// A legal hold double: holds some assets, fails for some, and runs an act the `at`-th time it is
/// asked about an asset.
#[derive(Default)]
pub struct Hold {
    held: BTreeSet<Uuid>,
    /// Asked about one of these the `at`-th time or later, it fails.
    fails: Vec<(Uuid, usize)>,
    /// Holds this asset from the `at`-th time it is asked about it.
    held_from: Option<(Uuid, usize)>,
    act: Option<(Uuid, usize, Act)>,
    asked: Mutex<HashMap<Uuid, usize>>,
    /// The timers of the transaction that asked last: statement, idle and lock.
    pub timers: Mutex<Option<(String, String, String)>>,
}

impl Hold {
    pub fn on(held: &[Uuid]) -> Self {
        Self {
            held: held.iter().copied().collect(),
            ..Self::default()
        }
    }

    pub fn failing(fails: &[(Uuid, usize)]) -> Self {
        Self {
            fails: fails.to_vec(),
            ..Self::default()
        }
    }

    /// Holds `asset` from the `at`-th time it is asked about it.
    pub fn late(asset: Uuid, at: usize) -> Self {
        Self {
            held_from: Some((asset, at)),
            ..Self::default()
        }
    }

    /// Holds nothing and runs `act` the `at`-th time it is asked about `asset`.
    pub fn acting<F>(asset: Uuid, at: usize, act: F) -> Self
    where
        F: Fn() -> BoxFuture<'static, ()> + Send + Sync + 'static,
    {
        Self {
            act: Some((asset, at, Box::new(act))),
            ..Self::default()
        }
    }

    /// How often it was asked about `asset`.
    pub fn times(&self, asset: Uuid) -> usize {
        self.asked.lock().unwrap().get(&asset).copied().unwrap_or(0)
    }
}

impl LegalHoldGuard<PgConnection> for Hold {
    fn held<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        _org_id: Uuid,
        object_type: &'a str,
        object_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>> {
        Box::pin(async move {
            assert_eq!(object_type, "asset");
            let timers = sqlx::query_as(
                "SELECT current_setting('statement_timeout'), \
                 current_setting('idle_in_transaction_session_timeout'), \
                 current_setting('lock_timeout')",
            )
            .fetch_one(&mut *conn)
            .await
            .unwrap();
            *self.timers.lock().unwrap() = Some(timers);
            let mut held = Vec::new();
            for id in object_ids {
                let time = {
                    let mut asked = self.asked.lock().unwrap();
                    let time = asked.entry(*id).or_insert(0);
                    *time += 1;
                    *time
                };
                if self
                    .fails
                    .iter()
                    .any(|(asset, at)| asset == id && time >= *at)
                {
                    return Err(StorageHookError {
                        hook: "legal-hold-double",
                        message: "the hold could not be read".to_owned(),
                        is_retryable: true,
                    });
                }
                if let Some((asset, at, act)) = &self.act
                    && (asset, *at) == (id, time)
                {
                    act().await;
                }
                let is_late = self
                    .held_from
                    .is_some_and(|(asset, at)| asset == *id && time >= at);
                if is_late || self.held.contains(id) {
                    held.push(*id);
                }
            }
            Ok(held)
        })
    }
}
