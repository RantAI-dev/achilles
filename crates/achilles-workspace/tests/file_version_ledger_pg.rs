#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The set-based storage ledger against PostgreSQL: `apply_ref_deltas` equals one
//! `apply_ref_delta` per blob with the summed deltas, and Trash, restore and purge of a file
//! with many versions run a fixed number of statements. Needs `--features pg-tests` and
//! `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

#[path = "support/events.rs"]
mod events;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::storage::{
    PgUploadReservationReleaser, RefDelta, apply_ref_delta, apply_ref_deltas, lock_org_storage,
    reconcile_org,
};
use achilles_workspace::{WorkspaceError, WorkspaceHooks, WorkspaceService};
use events::Events;
use pg::TestDb;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

/// splitmix64: the same list for the same seed on every machine.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }

    fn shuffle<T>(&mut self, items: &mut [T]) {
        for i in (1..items.len()).rev() {
            let j = usize::try_from(self.below(i as u64 + 1)).unwrap();
            items.swap(i, j);
        }
    }
}

/// One blob with the counts its refs row holds before the call; `(0, 0)` is no row.
#[derive(Clone, Copy, Debug)]
struct Blob {
    id: Uuid,
    size: i64,
    live: i32,
    trashed: i32,
}

impl Blob {
    fn new(size: i64, live: i32, trashed: i32) -> Self {
        Self {
            id: Uuid::now_v7(),
            size,
            live,
            trashed,
        }
    }

    fn delta(&self, live: i32, trashed: i32) -> RefDelta {
        RefDelta {
            blob_id: self.id,
            size_bytes: self.size,
            live,
            trashed,
        }
    }
}

/// Everything a ledger write may touch for one org.
#[derive(Debug, PartialEq, Eq)]
struct State {
    /// `(blob_id, size_bytes, live_ref_count, trashed_ref_count)` in blob order.
    refs: Vec<(Uuid, i64, i32, i32)>,
    /// `(active, trashed, reserved)` bytes.
    storage: (i64, i64, i64),
    /// `(payload, status, has no dedupe key, due about 24 hours from now)`.
    jobs: Vec<(String, String, bool, bool)>,
}

/// The state `blobs` describes: refs rows for counts above zero and the bytes partitioned
/// live-wins, computed here so it does not depend on the code under test.
fn state_of(blobs: &[Blob], reserved: i64, reclaimed: &[Uuid]) -> State {
    let mut refs = Vec::new();
    let (mut active, mut trashed) = (0, 0);
    for blob in blobs {
        if blob.live == 0 && blob.trashed == 0 {
            continue;
        }
        refs.push((blob.id, blob.size, blob.live, blob.trashed));
        if blob.live > 0 {
            active += blob.size;
        } else {
            trashed += blob.size;
        }
    }
    refs.sort_unstable();
    let mut jobs: Vec<_> = reclaimed
        .iter()
        .map(|id| {
            let payload = format!("{{\"blobId\": \"{id}\"}}");
            (payload, "pending".to_owned(), true, true)
        })
        .collect();
    jobs.sort();
    State {
        refs,
        storage: (active, trashed, reserved),
        jobs,
    }
}

async fn snapshot(conn: &mut PgConnection, org: Uuid) -> State {
    let refs = sqlx::query_as(
        "SELECT blob_id, size_bytes, live_ref_count, trashed_ref_count FROM workspace_blob_refs \
         WHERE org_id = $1 ORDER BY blob_id",
    )
    .bind(org)
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    let storage = sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes \
         FROM workspace_org_storage WHERE org_id = $1",
    )
    .bind(org)
    .fetch_one(&mut *conn)
    .await
    .unwrap();
    let jobs = sqlx::query_as(
        "SELECT payload::text, status, dedupe_key IS NULL, \
                abs(extract(epoch FROM run_at - now()) - 86400) < 300 \
         FROM scheduled_jobs WHERE org_id = $1 AND kind = 'blob.reclaim' ORDER BY payload::text",
    )
    .bind(org)
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    State {
        refs,
        storage,
        jobs,
    }
}

async fn committed_state(pool: &PgPool, org: Uuid) -> State {
    let mut conn = pool.acquire().await.unwrap();
    snapshot(&mut conn, org).await
}

async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Ledger Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

/// Inserts one ready blob per `(id, size)`.
async fn insert_blobs(pool: &PgPool, org: Uuid, blobs: &[(Uuid, i64)]) {
    let ids: Vec<Uuid> = blobs.iter().map(|(id, _)| *id).collect();
    let sizes: Vec<i64> = blobs.iter().map(|(_, size)| *size).collect();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, status, \
                            storage_key, expires_at, uploaded_at) \
         SELECT id, $1, $2, size, 'application/octet-stream', 'file.bin', 'ready', \
                'blobs/' || id::text, now() + interval '1 hour', now() \
         FROM unnest($3::uuid[], $4::bigint[]) AS t (id, size)",
    )
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(ids)
    .bind(sizes)
    .execute(pool)
    .await
    .unwrap();
}

/// A new org holding `blobs`, their refs rows (inserted in the order given) and the counters
/// that match them.
async fn seed(pool: &PgPool, blobs: &[Blob], reserved: i64) -> Uuid {
    let org = org(pool).await;
    let sizes: Vec<_> = blobs.iter().map(|b| (b.id, b.size)).collect();
    insert_blobs(pool, org, &sizes).await;
    for blob in blobs.iter().filter(|b| b.live + b.trashed > 0) {
        sqlx::query(
            "INSERT INTO workspace_blob_refs \
             (org_id, blob_id, size_bytes, live_ref_count, trashed_ref_count) \
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(org)
        .bind(blob.id)
        .bind(blob.size)
        .bind(blob.live)
        .bind(blob.trashed)
        .execute(pool)
        .await
        .unwrap();
    }
    let (active, trashed, reserved) = state_of(blobs, reserved, &[]).storage;
    sqlx::query(
        "INSERT INTO workspace_org_storage \
         (org_id, active_blob_bytes, trashed_blob_bytes, reserved_bytes) VALUES ($1, $2, $3, $4)",
    )
    .bind(org)
    .bind(active)
    .bind(trashed)
    .bind(reserved)
    .execute(pool)
    .await
    .unwrap();
    org
}

/// The set-based call in its own transaction, committed whatever it returns: a refused list
/// must have written nothing even for a caller that commits.
async fn apply_and_commit(
    pool: &PgPool,
    org: Uuid,
    deltas: &[RefDelta],
) -> Result<(), WorkspaceError> {
    let mut tx = pool.begin().await.unwrap();
    lock_org_storage(&mut tx, org).await.unwrap();
    let result = apply_ref_deltas(&mut tx, org, deltas).await;
    tx.commit().await.unwrap();
    result
}

/// A random case: the blobs before, the list, and the blobs after.
fn random_case(rng: &mut Rng) -> (Vec<Blob>, Vec<RefDelta>, Vec<Blob>) {
    let mut before = Vec::new();
    let mut after = Vec::new();
    let mut deltas = Vec::new();
    let count = |rng: &mut Rng| i32::try_from(rng.below(3)).unwrap();
    let step = |rng: &mut Rng| i32::try_from(rng.below(7)).unwrap() - 3;
    for _ in 0..1 + rng.below(12) {
        let size = 1 + i64::try_from(rng.below(10_000)).unwrap();
        let blob = Blob::new(size, count(rng), count(rng));
        let mut target = blob;
        // Untouched, listed with a zero sum, or moved to new counts (often to none).
        let parts = match rng.below(8) {
            0 => 0,
            1 => 2 + rng.below(3),
            2 | 3 => {
                (target.live, target.trashed) = (0, 0);
                1 + rng.below(4)
            }
            _ => {
                (target.live, target.trashed) = (count(rng), count(rng));
                1 + rng.below(4)
            }
        };
        // Only the sum is valid: a single part may take a count below zero.
        let (mut live, mut trashed) = (target.live - blob.live, target.trashed - blob.trashed);
        for part in 0..parts {
            let (l, t) = if part + 1 == parts {
                (live, trashed)
            } else {
                (step(rng), step(rng))
            };
            (live, trashed) = (live - l, trashed - t);
            deltas.push(blob.delta(l, t));
        }
        before.push(blob);
        after.push(target);
    }
    rng.shuffle(&mut before);
    rng.shuffle(&mut deltas);
    (before, deltas, after)
}

/// `apply_ref_delta` once per blob of the list with that blob's summed deltas, in blob order.
async fn one_by_one(conn: &mut PgConnection, org: Uuid, deltas: &[RefDelta]) {
    let mut sums: BTreeMap<Uuid, (i64, i32, i32)> = BTreeMap::new();
    for delta in deltas {
        let sum = sums
            .entry(delta.blob_id)
            .or_insert((delta.size_bytes, 0, 0));
        sum.1 += delta.live;
        sum.2 += delta.trashed;
    }
    for (blob, (size, live, trashed)) in sums {
        apply_ref_delta(conn, org, blob, size, live, trashed)
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn a_set_based_write_equals_one_write_per_blob_on_random_lists() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    for seed_number in 1..=150_u64 {
        eprintln!("seed {seed_number}");
        let mut rng = Rng(seed_number);
        let (before, deltas, after) = random_case(&mut rng);
        let reserved = i64::try_from(rng.below(1_000)).unwrap();
        let org = seed(pool, &before, reserved).await;

        // Both runs start from the same rows: each is rolled back after its snapshot.
        let mut tx = pool.begin().await.unwrap();
        lock_org_storage(&mut tx, org).await.unwrap();
        one_by_one(&mut tx, org, &deltas).await;
        let expected = snapshot(&mut tx, org).await;
        tx.rollback().await.unwrap();

        let mut tx = pool.begin().await.unwrap();
        lock_org_storage(&mut tx, org).await.unwrap();
        apply_ref_deltas(&mut tx, org, &deltas)
            .await
            .unwrap_or_else(|err| panic!("seed {seed_number}: {err:?} for {deltas:?}"));
        let actual = snapshot(&mut tx, org).await;
        tx.rollback().await.unwrap();

        assert_eq!(actual, expected, "seed {seed_number}: {deltas:?}");
        let reclaimed: Vec<Uuid> = before
            .iter()
            .filter(|b| b.live + b.trashed > 0)
            .filter(|b| {
                after
                    .iter()
                    .any(|a| a.id == b.id && a.live == 0 && a.trashed == 0)
            })
            .map(|b| b.id)
            .collect();
        assert_eq!(
            actual,
            state_of(&after, reserved, &reclaimed),
            "seed {seed_number}: {deltas:?}"
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn the_stored_size_of_a_row_wins_over_the_size_in_the_list() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let blob = Blob::new(100, 1, 0);
    let org = seed(pool, &[blob], 0).await;
    let other_size = RefDelta {
        size_bytes: 999,
        ..blob.delta(1, 0)
    };

    apply_and_commit(pool, org, &[other_size]).await.unwrap();

    let after = Blob { live: 2, ..blob };
    assert_eq!(committed_state(pool, org).await, state_of(&[after], 0, &[]));
    db.finish().await;
}

#[tokio::test]
async fn a_list_taking_one_blob_below_zero_is_an_internal_error_and_changes_nothing() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    // In id order: one that would gain, one that would be reclaimed, then per case a bad one,
    // then one that would move to Trash and one that would get its first row.
    let gains = Blob::new(10, 1, 0);
    let reclaimed = Blob::new(20, 1, 0);
    let live_only = Blob::new(40, 1, 0);
    let trashed_only = Blob::new(80, 0, 1);
    let absent = Blob::new(160, 0, 0);
    let moves = Blob::new(320, 1, 0);
    let fresh = Blob::new(640, 0, 0);
    let blobs = [
        gains,
        reclaimed,
        live_only,
        trashed_only,
        absent,
        moves,
        fresh,
    ];
    let org = seed(pool, &blobs, 7).await;
    let before = committed_state(pool, org).await;
    let good = [
        gains.delta(1, 0),
        reclaimed.delta(-1, 0),
        moves.delta(-1, 1),
        fresh.delta(1, 0),
    ];

    let cases = [
        ("live below zero", vec![live_only.delta(-2, 0)]),
        ("trashed below zero", vec![live_only.delta(0, -1)]),
        ("no live reference", vec![trashed_only.delta(-1, 0)]),
        ("no refs row", vec![absent.delta(-1, 0)]),
        (
            "a sum below zero",
            vec![
                live_only.delta(1, 0),
                live_only.delta(-2, 0),
                live_only.delta(-1, 0),
            ],
        ),
        ("an overflow", vec![live_only.delta(i32::MAX, 0)]),
    ];
    for (name, bad) in cases {
        let mut deltas = good.to_vec();
        deltas.extend(bad);

        let result = apply_and_commit(pool, org, &deltas).await;

        let err = result.expect_err(name);
        assert!(matches!(err, WorkspaceError::Hook(_)), "{name}: {err:?}");
        assert_eq!(ApiError::from(err).code(), ErrorCode::Internal, "{name}");
        assert_eq!(committed_state(pool, org).await, before, "{name}");
    }
    db.finish().await;
}

#[tokio::test]
async fn an_empty_list_and_a_list_summing_to_zero_change_nothing() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let live = Blob::new(10, 2, 0);
    let trashed = Blob::new(20, 0, 1);
    let absent = Blob::new(40, 0, 0);
    let org = seed(pool, &[live, trashed, absent], 7).await;
    let before = committed_state(pool, org).await;

    let cases = [
        ("an empty list", Vec::new()),
        (
            "a row whose deltas cancel",
            vec![live.delta(-2, 0), live.delta(2, 0)],
        ),
        (
            "a move to Trash and back",
            vec![live.delta(-2, 2), live.delta(2, -2)],
        ),
        (
            "cancelling deltas that pass below zero",
            vec![trashed.delta(0, -3), trashed.delta(0, 3)],
        ),
        (
            "no row, a removal listed first",
            vec![absent.delta(-1, 0), absent.delta(1, 0)],
        ),
        ("zero deltas", vec![absent.delta(0, 0), trashed.delta(0, 0)]),
    ];
    for (name, deltas) in cases {
        apply_and_commit(pool, org, &deltas)
            .await
            .unwrap_or_else(|err| panic!("{name}: {err:?}"));
        assert_eq!(committed_state(pool, org).await, before, "{name}");
    }
    db.finish().await;
}

#[tokio::test]
async fn reclaim_jobs_are_written_in_blob_id_order_one_per_blob_at_zero() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    // The order of insertion, which neither the job ids nor the payloads have to show.
    sqlx::raw_sql(
        "CREATE TABLE job_order (position bigserial, blob_id text); \
         CREATE FUNCTION record_job_order() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN INSERT INTO job_order (blob_id) VALUES (NEW.payload->>'blobId'); \
            RETURN NEW; END $$; \
         CREATE TRIGGER record_job_order AFTER INSERT ON scheduled_jobs \
         FOR EACH ROW EXECUTE FUNCTION record_job_order();",
    )
    .execute(pool)
    .await
    .unwrap();
    let mut rng = Rng(11);
    let mut blobs: Vec<Blob> = (0..60)
        .map(|i| match i % 3 {
            0 => Blob::new(10, 2, 0),
            1 => Blob::new(10, 0, 1),
            _ => Blob::new(10, 1, 1),
        })
        .collect();
    let mut deltas = Vec::new();
    let mut zeroed = Vec::new();
    for (i, blob) in blobs.iter().enumerate() {
        match i % 5 {
            // Kept: one reference more.
            0 => deltas.push(blob.delta(1, 0)),
            // At zero through two entries.
            1 => {
                deltas.push(blob.delta(-blob.live, 0));
                deltas.push(blob.delta(0, -blob.trashed));
                zeroed.push(blob.id.to_string());
            }
            _ => {
                deltas.push(blob.delta(-blob.live, -blob.trashed));
                zeroed.push(blob.id.to_string());
            }
        }
    }
    rng.shuffle(&mut blobs);
    rng.shuffle(&mut deltas);
    let org = seed(pool, &blobs, 0).await;

    apply_and_commit(pool, org, &deltas).await.unwrap();

    let written: Vec<String> =
        sqlx::query_scalar("SELECT blob_id FROM job_order ORDER BY position")
            .fetch_all(pool)
            .await
            .unwrap();
    zeroed.sort();
    assert_eq!(written, zeroed);
    db.finish().await;
}

fn hooks() -> WorkspaceHooks {
    WorkspaceHooks::builder()
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .with_duplicate_hook(Arc::new(DriveDuplicateHook))
        .build()
        .unwrap()
}

/// An active member of a new org, with the org tuples the permission checks read.
async fn member(pool: &PgPool) -> WorkspaceCaller {
    let org_id = org(pool).await;
    let user_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Ledger Member', 'test-hash', 'active')",
    )
    .bind(user_id)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(user_id)
    .execute(pool)
    .await
    .unwrap();
    let audit = AuditContext {
        actor: Actor::system(),
        request_id: None,
    };
    let tuples = org_role_tuples(org_id, user_id, OrgRole::Member).unwrap();
    let mut tx = pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, OrgId::new(org_id).unwrap(), &audit, &tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    WorkspaceCaller {
        user_id,
        org_id,
        role: OrgRole::Member,
        request_id: None,
    }
}

/// A file with `versions` versions, and the number of distinct blobs they name. Version 1 is
/// attached by the service; the others are rows as a later upload or restore leaves them.
/// Every fourth version from the second shares its predecessor's blob and thumbnail, and two
/// in four have a thumbnail.
async fn versioned_file(
    pool: &PgPool,
    service: &WorkspaceService,
    caller: &WorkspaceCaller,
    versions: i32,
) -> (Uuid, usize) {
    let org = caller.org_id;
    let mut contents: Vec<(Uuid, Option<Uuid>)> = Vec::new();
    for number in 1..=versions {
        let content = if number % 4 == 2 {
            contents[contents.len() - 1]
        } else {
            let thumbnail = (number % 4 == 1).then(Uuid::now_v7);
            (Uuid::now_v7(), thumbnail)
        };
        contents.push(content);
    }
    let distinct: BTreeSet<Uuid> = contents
        .iter()
        .flat_map(|(blob, thumbnail)| [Some(*blob), *thumbnail])
        .flatten()
        .collect();
    let sized: Vec<(Uuid, i64)> = distinct.iter().map(|id| (*id, 100)).collect();
    insert_blobs(pool, org, &sized).await;
    let first = contents[0];
    sqlx::query("UPDATE blobs SET uploaded_by = $2 WHERE id = $1")
        .bind(first.0)
        .bind(caller.user_id)
        .execute(pool)
        .await
        .unwrap();
    let asset = service
        .attach_file(caller, first.0, None, None)
        .await
        .unwrap()
        .id;

    let later = &contents[1..];
    let ids: Vec<Uuid> = later.iter().map(|_| Uuid::now_v7()).collect();
    sqlx::query(
        "INSERT INTO workspace_file_versions \
         (id, org_id, asset_id, version_number, blob_id, thumbnail_blob_id, created_by) \
         SELECT id, $1, $2, number, blob, thumbnail, $3 \
         FROM unnest($4::uuid[], $5::int[], $6::uuid[], $7::uuid[]) \
             AS t (id, number, blob, thumbnail)",
    )
    .bind(org)
    .bind(asset)
    .bind(caller.user_id)
    .bind(&ids)
    .bind((2..=versions).collect::<Vec<i32>>())
    .bind(later.iter().map(|c| c.0).collect::<Vec<Uuid>>())
    .bind(later.iter().map(|c| c.1).collect::<Vec<Option<Uuid>>>())
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE workspace_file_versions SET thumbnail_blob_id = $3 \
         WHERE asset_id = $1 AND org_id = $2 AND version_number = 1",
    )
    .bind(asset)
    .bind(org)
    .bind(first.1)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("UPDATE workspace_assets SET current_file_version_id = $2 WHERE id = $1")
        .bind(asset)
        .bind(ids.last().unwrap())
        .execute(pool)
        .await
        .unwrap();
    // The recount builds the ledger of the rows written above.
    reconcile_org(pool, org).await.unwrap();
    assert_no_drift(pool, org, "seed").await;
    (asset, distinct.len())
}

async fn assert_no_drift(pool: &PgPool, org: Uuid, step: &str) {
    let outcome = reconcile_org(pool, org).await.unwrap();
    assert!(!outcome.has_drift(), "{step}: {outcome:?}");
}

/// The SQL statements `events` saw: sqlx logs one `sqlx::query` event per statement.
fn statements(events: &Events) -> usize {
    events
        .recorded()
        .iter()
        .filter(|event| event.field("db.statement").is_some())
        .count()
}

/// The statements of Trash, restore from Trash and purge of one file with `versions` versions.
async fn trash_restore_purge(versions: i32) -> [usize; 3] {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let service = WorkspaceService::new(pool.clone(), perm, hooks());
    let caller = member(pool).await;
    let org = caller.org_id;
    let (asset, blobs) = versioned_file(pool, &service, &caller, versions).await;
    let (trash, restore, purge) = (Events::default(), Events::default(), Events::default());

    let guard = trash.install();
    service.trash_asset(&caller, asset).await.unwrap();
    drop(guard);
    assert_no_drift(pool, org, "trash").await;

    let guard = restore.install();
    service.restore_asset(&caller, asset).await.unwrap();
    drop(guard);
    assert_no_drift(pool, org, "restore").await;

    service.trash_asset(&caller, asset).await.unwrap();
    let guard = purge.install();
    service.purge_asset(&caller, asset).await.unwrap();
    drop(guard);
    assert_no_drift(pool, org, "purge").await;

    let left = committed_state(pool, org).await;
    assert_eq!((left.refs.len(), left.storage), (0, (0, 0, 0)));
    assert_eq!(left.jobs.len(), blobs, "one reclaim job per blob");
    db.finish().await;
    [statements(&trash), statements(&restore), statements(&purge)]
}

#[tokio::test]
async fn trash_restore_and_purge_run_the_same_statements_for_3_and_300_versions() {
    let few = trash_restore_purge(3).await;
    let many = trash_restore_purge(300).await;

    // A recorder that saw nothing would make any two counts equal.
    assert!(few.iter().all(|count| *count >= 5), "{few:?}");
    assert_eq!(
        many, few,
        "statements of [trash, restore, purge] for 300 and 3 versions"
    );
}
