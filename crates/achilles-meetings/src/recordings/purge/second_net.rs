//! The second net of the purge, run once a day: it looks in object storage for raw logs and open
//! uploads of recordings that ended or are gone and that no purge row names, and writes the row.
//! It deletes and aborts nothing itself. It also covers a database that was restored from an
//! older dump, which knows nothing of what was written since.

use std::collections::BTreeSet;

use sqlx::PgPool;
use uuid::Uuid;

use super::lock::run_locked;
use super::pager::{ObjectPager, UploadPager};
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
    /// Recordings the database does not know that got no row yet: something of theirs is young or
    /// has no time, or the run did not list everything.
    pub held_back: usize,
    /// Listings that did not reach their last page.
    pub failed_calls: usize,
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
    let store = deps.store.as_ref();
    let mut report = SecondNetReport::default();
    // Organization and recording, as the object names give them.
    let mut found: BTreeSet<(Uuid, Uuid)> = BTreeSet::new();

    let mut logs = ObjectPager::new(store, LOG_ROOT, timings.store_timeout);
    loop {
        match logs.next_page().await {
            Ok(Some(objects)) => {
                found.extend(objects.iter().filter_map(|(key, _)| parse_log_key(key)));
            }
            Ok(None) => break,
            Err(_failed) => {
                report.failed_calls += 1;
                break;
            }
        }
    }

    let mut log_uploads = UploadPager::new(store, LOG_ROOT, timings.store_timeout);
    loop {
        match log_uploads.next_page().await {
            Ok(Some(uploads)) => {
                found.extend(
                    uploads
                        .iter()
                        .filter_map(|(upload, _)| parse_log_key(&upload.key)),
                );
            }
            Ok(None) => break,
            Err(_failed) => {
                report.failed_calls += 1;
                break;
            }
        }
    }

    // The other recorder uploads under this prefix too. Only the name of a compose run counts.
    let mut output_uploads = UploadPager::new(store, OUTPUT_ROOT, timings.store_timeout);
    loop {
        match output_uploads.next_page().await {
            Ok(Some(uploads)) => found.extend(
                uploads
                    .iter()
                    .filter_map(|(upload, _)| parse_output_key(&upload.key)),
            ),
            Ok(None) => break,
            Err(_failed) => {
                report.failed_calls += 1;
                break;
            }
        }
    }

    report.found = found.len();
    for (org_id, recording_id) in found {
        if arm_if_unwatched(&deps.pool, org_id, recording_id).await? {
            report.armed += 1;
        }
    }
    Ok(report)
}

/// Writes the purge row of a recording that is missing, `ready` or `failed` and has none. A
/// recording that is still being captured or put together keeps its objects, and one that is
/// stored under another organization than its own is left alone.
async fn arm_if_unwatched(
    pool: &PgPool,
    org_id: Uuid,
    recording_id: Uuid,
) -> Result<bool, MeetingError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let watched: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM meeting_recording_purges WHERE recording_id = $1)",
    )
    .bind(recording_id)
    .fetch_one(&mut *tx)
    .await?;
    if watched {
        return Ok(false);
    }
    let recording: Option<(bool, bool)> = sqlx::query_as(
        "SELECT status IN ('ready', 'failed'), org_id = $2 \
         FROM meeting_recordings WHERE id = $1",
    )
    .bind(recording_id)
    .bind(org_id)
    .fetch_optional(&mut *tx)
    .await?;
    let leaves_objects = match recording {
        None => true,
        Some((has_ended, is_same_org)) => has_ended && is_same_org,
    };
    if !leaves_objects {
        return Ok(false);
    }
    write_purge_row(&mut tx, recording_id, org_id).await?;
    tx.commit().await?;
    Ok(true)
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
