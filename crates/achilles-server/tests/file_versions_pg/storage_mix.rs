//! Several seconds of random work by several people on a few files at once, through the real routes
//! and the real deletion pass. Afterwards the ledger equals a recount, no pinned version and
//! nothing a version needs is gone, and the deletion's audit rows count only bytes that were given
//! back. The seed is printed;
//! set `ACHILLES_SEED` to use one again.

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use achilles_blobs::ObjectStore;
use achilles_core::workspace_hooks::NoopLegalHoldGuard;
use achilles_workspace::storage::reconcile_org;
use axum::http::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::history::{list, restore};
use crate::pins::{file_with_versions, pin, pinned_by_sql};
use crate::thinning_support::{finished, thin_with};
use crate::world::{
    Call, Person, ROOMY, World, call, filled, id_of, post_version, purge, start_version, trash,
};

const LASTS: Duration = Duration::from_secs(8);
/// A loaded machine runs longer, until every action has happened, but never past this.
const AT_MOST: Duration = Duration::from_secs(60);
/// The most files at once; duplicates stop here, purges stop at [`FEWEST_FILES`].
const MOST_FILES: usize = 8;
const FEWEST_FILES: usize = 4;

/// A small generator, so a run can be repeated from the seed it printed.
struct Random(u64);

impl Random {
    fn below(&mut self, bound: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % bound.max(1) as u64) as usize
    }
}

fn seed() -> u64 {
    std::env::var("ACHILLES_SEED")
        .ok()
        .and_then(|text| text.parse().ok())
        .unwrap_or_else(|| std::time::UNIX_EPOCH.elapsed().unwrap().as_nanos() as u64 | 1)
}

#[derive(Clone, Copy, Debug)]
enum Act {
    Upload,
    SameBytes,
    Restore,
    Pin,
    Unpin,
    Trash,
    Untrash,
    Purge,
    Duplicate,
    Move,
}

/// How often each action is picked.
const WEIGHTS: [(Act, usize); 10] = [
    (Act::Upload, 6),
    (Act::SameBytes, 5),
    (Act::Restore, 5),
    (Act::Pin, 5),
    (Act::Unpin, 3),
    (Act::Trash, 1),
    (Act::Untrash, 3),
    (Act::Purge, 1),
    (Act::Duplicate, 1),
    (Act::Move, 2),
];

fn any_act(random: &mut Random) -> Act {
    let mut left = random.below(WEIGHTS.iter().map(|(_, weight)| weight).sum());
    for (act, weight) in WEIGHTS {
        if left < weight {
            return act;
        }
        left -= weight;
    }
    Act::Upload
}

/// Bytes that several uploads share.
fn common_bytes(random: &mut Random) -> Vec<u8> {
    let which = random.below(4);
    filled(u8::try_from(which + 1).unwrap(), 400 + which * 100)
}

struct Mix<'a> {
    world: &'a World,
    editors: Vec<Person>,
    space: Uuid,
    /// The file with the many pins, which is never purged, so they are there to be checked.
    crowded: Uuid,
    files: Mutex<Vec<Uuid>>,
    fresh: AtomicUsize,
    /// How often each action was accepted.
    done: Mutex<BTreeMap<String, usize>>,
    deleted: AtomicU64,
    started: Instant,
    seed: u64,
}

impl Mix<'_> {
    /// Whether the actors go on: for [`LASTS`], then until every action went through and a
    /// version was deleted.
    fn goes_on(&self) -> bool {
        let running = self.started.elapsed();
        let all_happened = self.done.lock().unwrap().len() == WEIGHTS.len()
            && self.deleted.load(Ordering::SeqCst) > 0;
        running < LASTS || (running < AT_MOST && !all_happened)
    }

    fn any_file(&self, random: &mut Random) -> Uuid {
        let files = self.files.lock().unwrap();
        files[random.below(files.len())]
    }

    /// Sends one request; `None` when the state it met refuses it. Anything else fails the run: a
    /// server error above all, and a 403, because nobody here loses access.
    async fn send(&self, request: Call) -> Option<Value> {
        let (status, body) = self.world.send(request).await;
        if status.is_success() {
            return Some(body);
        }
        assert!(
            [StatusCode::NOT_FOUND, StatusCode::CONFLICT].contains(&status),
            "seed {}: {status} {body}",
            self.seed
        );
        None
    }

    /// The id of the version the upload made.
    async fn upload(&self, who: &Person, asset: Uuid, bytes: &[u8]) -> Option<Uuid> {
        let created = self.send(start_version(who, asset, bytes)).await?;
        let blob = self.world.complete(who, &created, bytes).await;
        let posted = self.send(post_version(who, asset, blob)).await?;
        Some(id_of(&posted["version"]["id"]))
    }

    /// Whether the version is stored in the blob of an earlier version of its file.
    async fn shares_an_earlier_blob(&self, version: Uuid) -> bool {
        sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM workspace_file_versions v \
             JOIN workspace_file_versions earlier ON earlier.asset_id = v.asset_id \
                 AND earlier.blob_id = v.blob_id AND earlier.version_number < v.version_number \
             WHERE v.id = $1)",
        )
        .bind(version)
        .fetch_one(&self.world.pool)
        .await
        .unwrap()
    }

    /// The versions of the file as `who` lists them now: (id, is pinned), the current one first.
    async fn versions(&self, who: &Person, asset: Uuid) -> Option<Vec<(Uuid, bool)>> {
        let page = self.send(list(who, asset, "?limit=100")).await?;
        let data = page["data"].as_array().unwrap();
        Some(
            data.iter()
                .map(|version| {
                    (
                        id_of(&version["id"]),
                        version["isPinned"].as_bool().unwrap(),
                    )
                })
                .collect(),
        )
    }

    async fn act(&self, who: &Person, act: Act, random: &mut Random) -> bool {
        let owner = &self.world.owner;
        let asset = self.any_file(random);
        match act {
            Act::Upload => {
                let n = self.fresh.fetch_add(1, Ordering::SeqCst);
                let bytes = filled(u8::try_from(n % 200 + 10).unwrap(), 800 + n);
                self.upload(who, asset, &bytes).await.is_some()
            }
            Act::SameBytes => {
                let bytes = common_bytes(random);
                match self.upload(who, asset, &bytes).await {
                    Some(version) => self.shares_an_earlier_blob(version).await,
                    None => false,
                }
            }
            Act::Restore => {
                let Some(versions) = self.versions(who, asset).await else {
                    return false;
                };
                if versions.len() < 2 {
                    return false;
                }
                let old = versions[1 + random.below(versions.len() - 1)].0;
                let request = restore(who, asset, old, versions[0].0);
                self.send(request).await.is_some()
            }
            Act::Pin | Act::Unpin => {
                let Some(versions) = self.versions(who, asset).await else {
                    return false;
                };
                let wanted = matches!(act, Act::Pin);
                // An unpin picks among the pinned ones, or it would mostly change nothing.
                let choice: Vec<Uuid> = versions
                    .iter()
                    .filter(|(_, pinned)| *pinned != wanted)
                    .map(|(id, _)| *id)
                    .collect();
                if choice.is_empty() {
                    return false;
                }
                let version = choice[random.below(choice.len())];
                self.send(pin(who, asset, version, wanted)).await.is_some()
            }
            Act::Trash => self.send(trash(owner, asset)).await.is_some(),
            Act::Untrash => {
                let uri = format!("/v1/workspace/assets/{asset}/restore");
                self.send(call(owner, "POST", uri, None)).await.is_some()
            }
            Act::Purge => {
                if asset == self.crowded || self.files.lock().unwrap().len() <= FEWEST_FILES {
                    return false;
                }
                self.send(trash(owner, asset)).await;
                let purged = self.send(purge(owner, asset)).await.is_some();
                if purged {
                    self.files.lock().unwrap().retain(|file| *file != asset);
                }
                purged
            }
            Act::Duplicate => {
                if self.files.lock().unwrap().len() >= MOST_FILES {
                    return false;
                }
                let uri = format!("/v1/workspace/assets/{asset}/duplicate");
                let request = call(owner, "POST", uri, Some(json!({})));
                let Some(copy) = self.send(request).await else {
                    return false;
                };
                let copy = id_of(&copy["id"]);
                for editor in &self.editors {
                    let uri = format!("/v1/workspace/assets/{copy}/grants");
                    let body = json!({ "email": editor.email, "role": "editor" });
                    self.send(call(owner, "POST", uri, Some(body))).await;
                }
                self.files.lock().unwrap().push(copy);
                true
            }
            Act::Move => {
                let uri = format!("/v1/workspace/assets/{asset}/move");
                let space = (random.below(2) == 0).then_some(self.space);
                let body = json!({ "spaceId": space });
                self.send(call(owner, "POST", uri, Some(body)))
                    .await
                    .is_some()
            }
        }
    }

    async fn person(&self, who: &Person, number: u64) {
        let mut random = Random(self.seed.wrapping_mul(2 * number + 3) | 1);
        while self.goes_on() {
            let act = any_act(&mut random);
            if self.act(who, act, &mut random).await {
                *self
                    .done
                    .lock()
                    .unwrap()
                    .entry(format!("{act:?}"))
                    .or_default() += 1;
            }
        }
    }

    /// Makes one file's history old, under the file's row like every writer of a version row, and
    /// runs the pass.
    async fn thinner(&self) {
        let mut random = Random(self.seed.rotate_left(23) | 1);
        while self.goes_on() {
            let asset = self.any_file(&mut random);
            let mut tx = self.world.pool.begin().await.unwrap();
            sqlx::query("SELECT 1 FROM workspace_assets WHERE id = $1 FOR UPDATE")
                .bind(asset)
                .execute(&mut *tx)
                .await
                .unwrap();
            sqlx::query(
                "UPDATE workspace_file_versions \
                 SET superseded_at = superseded_at - interval '31 days', \
                     unpinned_at = unpinned_at - interval '25 hours' \
                 WHERE asset_id = $1",
            )
            .bind(asset)
            .execute(&mut *tx)
            .await
            .unwrap();
            tx.commit().await.unwrap();
            let pass = thin_with(&self.world.pool, &NoopLegalHoldGuard).await;
            let done = finished(pass);
            assert_eq!(done.failed, 0, "seed {}: {done:?}", self.seed);
            self.deleted.fetch_add(done.deleted, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

/// Notes, by transaction, the refs rows that are removed and the bytes each thinning audit row
/// claims, so the claim can be checked against what was really given back. Notes every pin and
/// unpin too, after the pins there are now: their audit rows are written under the file's row, so
/// the numbers of the notes follow the order in which the changes of one file were committed.
async fn watch_the_rows(world: &World) {
    sqlx::raw_sql(
        "CREATE TABLE test_given_back (tx xid8 NOT NULL, bytes bigint NOT NULL); \
         CREATE TABLE test_claimed (tx xid8 NOT NULL, bytes bigint NOT NULL); \
         CREATE FUNCTION test_note_given_back() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN INSERT INTO test_given_back \
              VALUES (pg_current_xact_id(), OLD.size_bytes); RETURN NULL; END $$; \
         CREATE TRIGGER trg_test_given_back AFTER DELETE ON workspace_blob_refs \
         FOR EACH ROW EXECUTE FUNCTION test_note_given_back(); \
         CREATE FUNCTION test_note_claimed() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN INSERT INTO test_claimed \
              VALUES (pg_current_xact_id(), (NEW.metadata->>'freedBytes')::bigint); \
            RETURN NULL; END $$; \
         CREATE TRIGGER trg_test_claimed AFTER INSERT ON audit_logs FOR EACH ROW \
         WHEN (NEW.action = 'workspace.file_versions_thinned') \
         EXECUTE FUNCTION test_note_claimed(); \
         CREATE TABLE test_pins (n bigserial, asset uuid NOT NULL, number int NOT NULL, \
             pinned boolean NOT NULL); \
         INSERT INTO test_pins (asset, number, pinned) \
             SELECT asset_id, version_number, true FROM workspace_file_versions WHERE is_pinned; \
         CREATE FUNCTION test_note_pin() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN INSERT INTO test_pins (asset, number, pinned) \
              VALUES (NEW.object_id, (NEW.metadata->>'versionNumber')::int, \
                NEW.action = 'workspace.file_version_pinned'); \
            RETURN NULL; END $$; \
         CREATE TRIGGER trg_test_pin AFTER INSERT ON audit_logs FOR EACH ROW \
         WHEN (NEW.action IN ('workspace.file_version_pinned', \
             'workspace.file_version_unpinned')) \
         EXECUTE FUNCTION test_note_pin();",
    )
    .execute(&world.pool)
    .await
    .unwrap();
}

/// What must hold after any mix of work.
async fn check(world: &World, seed: u64) {
    let pool = &world.pool;
    let outcome = reconcile_org(pool, world.org).await.unwrap();
    assert!(!outcome.has_drift(), "seed {seed}: {outcome:?}");

    let none = |sql: &'static str| async move {
        let found: Vec<Uuid> = sqlx::query_scalar(sql).fetch_all(pool).await.unwrap();
        assert_eq!(found, Vec::<Uuid>::new(), "seed {seed}: {sql}");
    };
    // Exactly one current version: the file points at the one version that was never superseded.
    none(
        "SELECT a.id FROM workspace_assets a WHERE a.kind = 'file' AND ( \
             (SELECT count(*) FROM workspace_file_versions v \
                WHERE v.asset_id = a.id AND v.superseded_at IS NULL) <> 1 \
             OR NOT EXISTS (SELECT 1 FROM workspace_file_versions v \
                WHERE v.asset_id = a.id AND v.id = a.current_file_version_id \
                  AND v.superseded_at IS NULL))",
    )
    .await;
    none(
        "SELECT asset_id FROM workspace_file_versions WHERE is_pinned \
         GROUP BY asset_id HAVING count(*) > 200",
    )
    .await;
    // A version whose last change was a pin is still there, unless its whole file was purged.
    let gone: Vec<(Uuid, i32)> = sqlx::query_as(
        "SELECT p.asset, p.number FROM ( \
             SELECT DISTINCT ON (asset, number) asset, number, pinned FROM test_pins \
             ORDER BY asset, number, n DESC) p \
         WHERE p.pinned \
           AND EXISTS (SELECT 1 FROM workspace_assets a WHERE a.id = p.asset) \
           AND NOT EXISTS (SELECT 1 FROM workspace_file_versions v \
                WHERE v.asset_id = p.asset AND v.version_number = p.number)",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(
        gone,
        [],
        "seed {seed}: pinned versions are gone (file, number)"
    );
    // Every blob of a version is there and counted.
    none(
        "SELECT v.id FROM workspace_file_versions v \
         CROSS JOIN LATERAL (VALUES (v.blob_id), (v.thumbnail_blob_id)) u(blob) \
         LEFT JOIN blobs b ON b.id = u.blob AND b.status = 'ready' \
         LEFT JOIN workspace_blob_refs r ON r.blob_id = u.blob \
         WHERE u.blob IS NOT NULL AND (b.id IS NULL OR r.blob_id IS NULL)",
    )
    .await;
    // The same bytes twice in one file are stored once. The rows written by SQL all claim the same
    // hash, which is not theirs.
    none(
        "SELECT v.asset_id FROM workspace_file_versions v JOIN blobs b ON b.id = v.blob_id \
         WHERE b.sha256 <> decode(repeat('00', 32), 'hex') \
         GROUP BY v.asset_id \
         HAVING count(DISTINCT b.id) <> count(DISTINCT (b.sha256, b.size, b.content_type))",
    )
    .await;
    // Every blob that nothing counts or reserves has its reclaim job.
    none(
        "SELECT b.id FROM blobs b \
         WHERE NOT EXISTS (SELECT 1 FROM workspace_blob_refs r WHERE r.blob_id = b.id) \
           AND NOT EXISTS (SELECT 1 FROM workspace_upload_reservations r WHERE r.blob_id = b.id) \
           AND NOT EXISTS (SELECT 1 FROM scheduled_jobs j \
                WHERE j.kind = 'blob.reclaim' AND j.payload->>'blobId' = b.id::text)",
    )
    .await;

    let wrong: Vec<(i64, i64)> = sqlx::query_as(
        "SELECT c.bytes, coalesce(sum(g.bytes), 0)::bigint FROM test_claimed c \
         LEFT JOIN test_given_back g ON g.tx = c.tx \
         GROUP BY c.tx, c.bytes HAVING c.bytes <> coalesce(sum(g.bytes), 0)",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(wrong, [], "seed {seed}: (claimed, given back)");
}

/// Runs every reclaim job, as if their day had passed, and then every version's bytes are there.
async fn reclaim_everything(world: &World, seed: u64) {
    let due = "SELECT count(*) FROM scheduled_jobs \
               WHERE org_id = $1 AND kind = 'blob.reclaim' AND status = 'pending'";
    for _ in 0..200 {
        if world.count(due, world.org).await == 0 {
            break;
        }
        world.run_reclaims().await;
    }
    assert_eq!(world.count(due, world.org).await, 0, "seed {seed}");
    let keys: Vec<String> = sqlx::query_scalar(
        "SELECT b.storage_key FROM workspace_file_versions v JOIN blobs b ON b.id = v.blob_id \
         WHERE b.sha256 <> decode(repeat('00', 32), 'hex')",
    )
    .fetch_all(&world.pool)
    .await
    .unwrap();
    for key in keys {
        let size = world.store.head(&key).await.unwrap();
        assert!(size.is_some(), "seed {seed}: the bytes at {key} are gone");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn storage_mix() {
    let seed = seed();
    println!("storage_mix seed: {seed} (set ACHILLES_SEED to repeat)");
    let world = World::new(ROOMY).await;
    let mut editors = Vec::new();
    for name in ["maya", "jonas", "priya"] {
        editors.push(world.member(&format!("{name}@acme.test")).await);
    }
    let body = json!({ "name": "Site plans", "visibility": "company", "defaultAccess": "edit" });
    let request = call(
        &world.owner,
        "POST",
        "/v1/workspace/spaces".to_owned(),
        Some(body),
    );
    let space = id_of(&world.ok(request, StatusCode::CREATED).await["id"]);

    // One file close to the limit of pins, so the mix meets it.
    let (crowded, _) = file_with_versions(&world, 199).await;
    pinned_by_sql(&world, crowded, 2, 199).await;
    let mut files = vec![crowded];
    for tag in 1..=4_u8 {
        let (asset, _) = world.file(&filled(tag, 300 + 100 * usize::from(tag))).await;
        files.push(asset);
    }
    for file in &files {
        for editor in &editors {
            world.grant(*file, editor, "editor").await;
        }
    }
    watch_the_rows(&world).await;

    let mix = Mix {
        world: &world,
        editors,
        space,
        crowded,
        files: Mutex::new(files),
        fresh: AtomicUsize::new(0),
        done: Mutex::default(),
        deleted: AtomicU64::new(0),
        started: Instant::now(),
        seed,
    };
    tokio::join!(
        mix.thinner(),
        mix.person(&world.owner, 0),
        mix.person(&mix.editors[0], 1),
        mix.person(&mix.editors[1], 2),
        mix.person(&mix.editors[2], 3),
    );

    let done = mix.done.lock().unwrap().clone();
    let deleted = mix.deleted.load(Ordering::SeqCst);
    println!("storage_mix: {done:?}, {deleted} versions deleted");
    assert!(deleted > 0, "seed {seed}: no pass deleted anything");
    for (act, _) in WEIGHTS {
        let name = format!("{act:?}");
        assert!(
            done.contains_key(&name),
            "seed {seed}: no {name} went through"
        );
    }
    check(&world, seed).await;
    reclaim_everything(&world, seed).await;
    world.finish().await;
}
