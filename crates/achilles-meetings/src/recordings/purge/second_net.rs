//! The second net of the purge, run once a day: it looks in object storage for raw logs and open
//! uploads of recordings that ended or are gone and that no purge row names, and writes the row.
//! It deletes and aborts nothing itself. It also covers a database that was restored from an
//! older dump, which knows nothing of what was written since. A recording the database does not
//! know gets its row only when all of it is old by the store's own times and every listing was
//! complete.

use std::collections::{BTreeMap, HashSet};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use sqlx::PgPool;
use uuid::Uuid;

use super::lock::run_locked;
use super::pager::{ObjectPager, UploadPager};
use super::store::RecordingPurgeStore;
use super::{PurgeTimings, RecordingPurgeDeps, log_prefix};
use crate::error::MeetingError;
use crate::recordings::transitions::write_purge_row;
use crate::recordings::types::is_recording_output_key;

const LOG_ROOT: &str = "recording-logs/";
const OUTPUT_ROOT: &str = "egress/";

/// What one run of the second net did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SecondNetReport {
    /// Another server held the lock, so this run did nothing.
    pub skipped_locked: bool,
    /// Recordings found in object storage.
    pub found: usize,
    /// Purge rows written.
    pub armed: usize,
    /// Recordings that got no row yet. The database does not know them and something of theirs is
    /// young or has no time, or the run did not list everything, or it ended before their turn.
    pub held_back: usize,
    /// Listings that failed before their last page.
    pub failed_calls: usize,
    /// The run reached its overall time limit with work left.
    pub out_of_time: bool,
}

impl SecondNetReport {
    /// Whether the run got through all listings and recordings.
    pub(super) const fn listed_everything(&self) -> bool {
        self.failed_calls == 0 && !self.out_of_time
    }
}

/// Runs the second net once, under the purge lock.
pub async fn purge_second_net_once(
    deps: &RecordingPurgeDeps,
) -> Result<SecondNetReport, MeetingError> {
    purge_second_net_once_with(deps, PurgeTimings::DEFAULT).await
}

/// Same as [`purge_second_net_once`] with injectable intervals for tests.
#[doc(hidden)]
pub async fn purge_second_net_once_with(
    deps: &RecordingPurgeDeps,
    timings: PurgeTimings,
) -> Result<SecondNetReport, MeetingError> {
    let report = run_locked(&deps.pool, second_net(deps, timings)).await?;
    Ok(report.unwrap_or(SecondNetReport {
        skipped_locked: true,
        ..SecondNetReport::default()
    }))
}

async fn second_net(
    deps: &RecordingPurgeDeps,
    timings: PurgeTimings,
) -> Result<SecondNetReport, MeetingError> {
    let mut run = Run::new(deps.store.as_ref(), timings);
    run.objects(LOG_ROOT, parse_log_key).await;
    run.uploads(LOG_ROOT, parse_log_key).await;
    // The other recorder uploads under this prefix too. Only the name of a compose run counts.
    run.uploads(OUTPUT_ROOT, parse_output_key).await;
    run.arm(&deps.pool).await?;
    Ok(run.report)
}

/// Gives the organization and the recording a key names, or `None`.
type ParseKey = fn(&str) -> Option<(Uuid, Uuid)>;

/// One run of the second net.
struct Run<'a> {
    store: &'a dyn RecordingPurgeStore,
    timings: PurgeTimings,
    started: Instant,
    /// Everything of an unknown recording must be from before this time, in milliseconds since
    /// 1970.
    cutoff_ms: i64,
    /// Organization and recording, as the object names give them. With a name: only open uploads
    /// under that one name of a compose run were found. `None`: something else was found too.
    found: BTreeMap<(Uuid, Uuid), Option<String>>,
    /// Recordings with an object or an open upload that is young or has no time.
    recent: HashSet<Uuid>,
    report: SecondNetReport,
}

impl<'a> Run<'a> {
    fn new(store: &'a dyn RecordingPurgeStore, timings: PurgeTimings) -> Self {
        // A clock before 1970 gives 0, and then nothing counts as old.
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |now| i64::try_from(now.as_millis()).unwrap_or(i64::MAX));
        let min_age_ms = i64::try_from(timings.unknown_min_age.as_millis()).unwrap_or(i64::MAX);
        Self {
            store,
            timings,
            started: Instant::now(),
            cutoff_ms: now_ms.saturating_sub(min_age_ms),
            found: BTreeMap::new(),
            recent: HashSet::new(),
            report: SecondNetReport::default(),
        }
    }

    /// Whether the listings are over their time limit. Asked only while there is one left.
    fn is_out_of_time(&mut self) -> bool {
        if self.started.elapsed() > self.timings.second_net_limit {
            self.report.out_of_time = true;
        }
        self.report.out_of_time
    }

    /// `run_key` is the name of a compose run when the thing found is an open upload under it.
    fn note(&mut self, ids: Option<(Uuid, Uuid)>, run_key: Option<String>, time_ms: Option<i64>) {
        let Some((org_id, recording_id)) = ids else {
            return;
        };
        self.found
            .entry((org_id, recording_id))
            .and_modify(|only| {
                if *only != run_key {
                    *only = None;
                }
            })
            .or_insert(run_key);
        if time_ms.is_none_or(|time_ms| time_ms >= self.cutoff_ms) {
            self.recent.insert(recording_id);
        }
    }

    async fn objects(&mut self, root: &str, parse: ParseKey) {
        let mut pager = ObjectPager::new(self.store, root, self.timings.store_timeout);
        while !pager.is_done() {
            if self.is_out_of_time() {
                return;
            }
            let Ok(page) = pager.next_page().await else {
                self.report.failed_calls += 1;
                return;
            };
            for (key, modified_ms) in page.into_iter().flatten() {
                self.note(parse(&key), None, modified_ms);
            }
        }
    }

    async fn uploads(&mut self, root: &str, parse: ParseKey) {
        let mut pager = UploadPager::new(self.store, root, self.timings.store_timeout);
        while !pager.is_done() {
            if self.is_out_of_time() {
                return;
            }
            let Ok(page) = pager.next_page().await else {
                self.report.failed_calls += 1;
                return;
            };
            for (upload, started_ms) in page.into_iter().flatten() {
                let ids = parse(&upload.key);
                let run_key = (root == OUTPUT_ROOT).then_some(upload.key);
                self.note(ids, run_key, started_ms);
            }
        }
    }

    /// Writes the missing rows. A run whose listing took all its time still goes through what it
    /// found, because a recording the database knows needs no complete listing. That has the same
    /// limit again, and the next run goes on from there. It calls the store no more.
    async fn arm(&mut self, pool: &PgPool) -> Result<(), MeetingError> {
        let found = std::mem::take(&mut self.found);
        self.report.found = found.len();
        // The listings are over: the time it takes to write the rows makes none of them incomplete.
        let listed_everything = self.report.listed_everything();
        let started = Instant::now();
        for (index, ((org_id, recording_id), only_upload)) in found.into_iter().enumerate() {
            if started.elapsed() > self.timings.second_net_limit {
                self.report.out_of_time = true;
                self.report.held_back += self.report.found - index;
                break;
            }
            // Without every listing, a young object of this recording may have been missed.
            let may_arm_unknown = listed_everything && !self.recent.contains(&recording_id);
            let only_upload = only_upload.as_deref();
            match arm_if_unwatched(pool, org_id, recording_id, only_upload, may_arm_unknown).await?
            {
                Armed::Written => self.report.armed += 1,
                Armed::HeldBack => self.report.held_back += 1,
                Armed::NotNeeded => {}
            }
        }
        Ok(())
    }
}

/// What the second net did with one recording it found.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Armed {
    /// Its purge row is written.
    Written,
    /// The database does not know it, and it may not get its row in this run.
    HeldBack,
    /// It has a row, or its objects stay.
    NotNeeded,
}

/// Writes the purge row of a recording that is missing, `ready` or `failed` and has none. One
/// that is missing gets it only with `may_arm_unknown`. A recording that is still being captured
/// or put together keeps its objects, and one that is stored under another organization than its
/// own is left alone. So is a `ready` one of which only uploads under the name of its own file
/// were found (`only_upload`): the purge keeps those, so a row would do nothing again and again.
async fn arm_if_unwatched(
    pool: &PgPool,
    org_id: Uuid,
    recording_id: Uuid,
    only_upload: Option<&str>,
    may_arm_unknown: bool,
) -> Result<Armed, MeetingError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let watched: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM meeting_recording_purges WHERE recording_id = $1)",
    )
    .bind(recording_id)
    .fetch_one(&mut *tx)
    .await?;
    if watched {
        return Ok(Armed::NotNeeded);
    }
    let recording: Option<(bool, bool)> = sqlx::query_as(
        "SELECT status = 'failed' \
                OR (status = 'ready' AND storage_key IS DISTINCT FROM $3), \
                org_id = $2 \
         FROM meeting_recordings WHERE id = $1",
    )
    .bind(recording_id)
    .bind(org_id)
    .bind(only_upload)
    .fetch_optional(&mut *tx)
    .await?;
    match recording {
        None if !may_arm_unknown => return Ok(Armed::HeldBack),
        Some((has_leftovers, is_same_org)) if !(has_leftovers && is_same_org) => {
            return Ok(Armed::NotNeeded);
        }
        None | Some(_) => {}
    }
    write_purge_row(&mut tx, recording_id, org_id).await?;
    tx.commit().await?;
    Ok(Armed::Written)
}

/// The organization and recording of a raw log object, `recording-logs/{org}/{recording}/...`.
/// A name whose ids are not written the way the purge writes them belongs to nobody it knows.
fn parse_log_key(key: &str) -> Option<(Uuid, Uuid)> {
    let rest = key.strip_prefix(LOG_ROOT)?;
    let (org, rest) = rest.split_once('/')?;
    let (recording, _name) = rest.split_once('/')?;
    let org_id = Uuid::try_parse(org).ok()?;
    let recording_id = Uuid::try_parse(recording).ok()?;
    key.starts_with(&log_prefix(org_id, recording_id))
        .then_some((org_id, recording_id))
}

/// The organization and recording of the file of a compose run,
/// `egress/{org}/{recording}.f{fence, 10 digits}.mp4`. Every other name gives `None`.
fn parse_output_key(key: &str) -> Option<(Uuid, Uuid)> {
    let rest = key.strip_prefix(OUTPUT_ROOT)?;
    let (org, name) = rest.split_once('/')?;
    let (recording, _ending) = name.split_once('.')?;
    let org_id = Uuid::try_parse(org).ok()?;
    let recording_id = Uuid::try_parse(recording).ok()?;
    is_recording_output_key(key, org_id, recording_id).then_some((org_id, recording_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::recordings::types::recording_output_key;

    const ORG: Uuid = Uuid::from_u128(1);
    const REC: Uuid = Uuid::from_u128(2);

    #[test]
    fn a_log_key_names_its_recording_only_in_the_form_the_purge_builds() {
        let prefix = log_prefix(ORG, REC);
        assert_eq!(
            parse_log_key(&format!("{prefix}0000000001-000000.mlog")),
            Some((ORG, REC))
        );
        assert_eq!(
            parse_log_key(&format!("{prefix}deeper/name")),
            Some((ORG, REC))
        );
        for strange in [
            "recording-logs/".to_owned(),
            format!("recording-logs/{}/name.mlog", ORG.hyphenated()),
            format!("recording-logs/{}/{}", ORG.hyphenated(), REC.hyphenated()),
            format!("recording-logs/{}/{}/x", ORG.simple(), REC.hyphenated()),
            format!(
                "recording-logs/{}/{}/x",
                ORG.hyphenated(),
                REC.hyphenated()
                    .to_string()
                    .to_uppercase()
                    .replace('0', "A")
            ),
            format!("egress/{}/{}/x", ORG.hyphenated(), REC.hyphenated()),
            format!("x/{prefix}name"),
        ] {
            assert_eq!(parse_log_key(&strange), None, "{strange}");
        }
    }

    #[test]
    fn an_output_key_names_its_recording_only_as_the_file_of_a_compose_run() {
        let key = recording_output_key(ORG, REC, 3);
        assert_eq!(parse_output_key(&key), Some((ORG, REC)));
        let plain = format!("egress/{}/{}.mp4", ORG.hyphenated(), REC.hyphenated());
        for other in [
            plain,
            key.replace(".f0000000003", ".f000000003"),
            key.replace(".mp4", ".mp4.part"),
            key.replace("egress/", "recording-logs/"),
            format!("egress/{}/blob-{}.mp4", ORG.hyphenated(), REC.hyphenated()),
            format!("x/{key}"),
        ] {
            assert_eq!(parse_output_key(&other), None, "{other}");
        }
    }
}
