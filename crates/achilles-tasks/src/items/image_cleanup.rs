//! Scheduled cleanup for unused work item images (`work.image_cleanup`).
//!
//! # Lock order
//!
//! The job runner holds `scheduled_jobs` (`FOR UPDATE`). This handler then locks only
//! `tasks` (`FOR UPDATE`) before checking `work_comments`, deleting the `work_item_images` row,
//! recording the audit event, and inserting `blob.reclaim` (`dedupe_key: None`).
//!
//! It never takes the Work org advisory lock (`hashtextextended(org_id, 7)`), `teams`,
//! `organizations` (`FOR UPDATE`), `workspace_org_storage`, or `blobs` (deleting a child row in
//! `work_item_images` does not lock the referenced `blobs` row). Inserting `blob.reclaim` into
//! `scheduled_jobs` takes `FOR KEY SHARE` on `organizations` through its `org_id` foreign key;
//! deleting an organization may therefore wait or deadlock with this handler, and the job retry
//! handles that. Every scheduler (`register_image`, `register_images_in_create`, `patch_item`,
//! `bulk_edit_items`) inserts `work.image_cleanup` with `dedupe_key: None`, so none of them waits
//! on a runner-held job row:
//! - `patch_item` / `bulk_edit_items`: `advisory(7)` -> `tasks FOR UPDATE` -> `INSERT scheduled_jobs`
//! - `register_image`: `advisory(7)` -> `tasks FOR SHARE` -> `organizations FOR KEY SHARE` ->
//!   `workspace_org_storage FOR UPDATE` -> `blobs FOR SHARE` -> `INSERT scheduled_jobs`
//! - `create_comment`: `advisory(7)` -> `INSERT work_comments` (`tasks FOR KEY SHARE` via FK)
//! - `team_delete`: `teams FOR UPDATE` -> `tasks FOR UPDATE`
//! - `blob.reclaim`: `scheduled_jobs` -> `blobs FOR UPDATE`
//!
//! Because `FOR UPDATE` on `tasks` conflicts with `FOR UPDATE`, `FOR SHARE`, and `FOR KEY SHARE`,
//! no concurrent patch, registration, or comment on this item can add an image address unseen
//! while this handler checks and deletes. A comment on another item locks only that item, so its
//! `attachment_ids` are seen once committed, not while it is still being written.
//! Audit events are written to `audit_logs`, which has no foreign key to `organizations` or `tasks`.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use achilles_audit::{Actor, AuditError, AuditEvent, Outcome};
use achilles_db::BoxFuture;
use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobRegistry, JobRegistryError, NewScheduledJob, RecoveryPolicy,
    ScheduledJobHandler, schedule_job, schedule_jobs,
};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

/// The scheduled job kind that removes an unreferenced `work_item_images` row.
pub const WORK_IMAGE_CLEANUP_JOB: &str = "work.image_cleanup";

/// Seven days before an unreferenced registered image is removed, so an open draft does not lose
/// its picture.
pub const WORK_IMAGE_CLEANUP_GRACE_SECS: i64 = 7 * 86_400;

const HANDLER_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a failed cleanup is run again. The age counts from the row's `created_at`, a whole
/// grace period before the job is due, so this must stay well above that period.
const RECOVERY_MAX_AGE: Duration = Duration::from_secs(30 * 86_400);

const COMMENT_PAGE_SIZE: i64 = 100;

/// Registers [`WorkImageCleanupHandler`] on `registry`.
pub fn register_job_handlers(registry: JobRegistry) -> Result<JobRegistry, JobRegistryError> {
    registry.register(Arc::new(WorkImageCleanupHandler))
}

/// Schedules `work.image_cleanup` for `(org_id, item_id, blob_id)` due after
/// [`WORK_IMAGE_CLEANUP_GRACE_SECS`], in the caller's transaction.
///
/// Uses no dedupe key so callers holding `tasks` or Work org locks never block on a runner-held
/// pending job row (see module docs).
pub(crate) async fn schedule_work_image_cleanup(
    conn: &mut PgConnection,
    org_id: Uuid,
    item_id: Uuid,
    blob_id: Uuid,
) -> Result<(), sqlx::Error> {
    let run_at_ms = cleanup_run_at(conn).await?;
    schedule_job(conn, &cleanup_job(org_id, item_id, blob_id, run_at_ms)).await?;
    Ok(())
}

/// Schedules `work.image_cleanup` for every registered image of `item_id` whose UUID appeared in
/// `old_texts` and no longer appears in `new_texts` (case-insensitive).
pub(crate) async fn schedule_removed_image_cleanups(
    conn: &mut PgConnection,
    org_id: Uuid,
    item_id: Uuid,
    old_texts: &[&str],
    new_texts: &[&str],
) -> Result<(), sqlx::Error> {
    let mut old_ids = BTreeSet::new();
    for text in old_texts {
        collect_uuids_normalized(text, &mut old_ids);
    }
    if old_ids.is_empty() {
        return Ok(());
    }
    let mut new_ids = BTreeSet::new();
    for text in new_texts {
        collect_uuids_normalized(text, &mut new_ids);
    }
    let removed: Vec<Uuid> = old_ids.difference(&new_ids).copied().collect();
    if removed.is_empty() {
        return Ok(());
    }
    let registered: Vec<Uuid> = sqlx::query_scalar(
        "SELECT blob_id FROM work_item_images
         WHERE org_id = $1 AND item_id = $2 AND blob_id = ANY($3)
         ORDER BY blob_id",
    )
    .bind(org_id)
    .bind(item_id)
    .bind(&removed)
    .fetch_all(&mut *conn)
    .await?;
    if registered.is_empty() {
        return Ok(());
    }
    let run_at_ms = cleanup_run_at(conn).await?;
    let jobs: Vec<NewScheduledJob> = registered
        .into_iter()
        .map(|blob_id| cleanup_job(org_id, item_id, blob_id, run_at_ms))
        .collect();
    schedule_jobs(conn, &jobs).await
}

/// `now()` is the start of the transaction, so a wait for a lock would shorten the grace period.
async fn cleanup_run_at(conn: &mut PgConnection) -> Result<i64, sqlx::Error> {
    let now_ms: i64 =
        sqlx::query_scalar("SELECT trunc(extract(epoch FROM clock_timestamp()) * 1000)::bigint")
            .fetch_one(conn)
            .await?;
    Ok(now_ms.saturating_add(WORK_IMAGE_CLEANUP_GRACE_SECS.saturating_mul(1000)))
}

fn cleanup_job(org_id: Uuid, item_id: Uuid, blob_id: Uuid, run_at_ms: i64) -> NewScheduledJob {
    NewScheduledJob {
        id: Uuid::now_v7(),
        org_id,
        kind: WORK_IMAGE_CLEANUP_JOB.to_owned(),
        run_at_ms,
        payload: json!({ "itemId": item_id, "blobId": blob_id }),
        dedupe_key: None,
    }
}

/// Collects every UUID literal found in `text` (case-insensitive).
fn collect_uuids(text: &str, out: &mut BTreeSet<Uuid>) {
    let bytes = text.as_bytes();
    if bytes.len() < 36 {
        return;
    }
    let mut i = 0;
    while i + 36 <= bytes.len() {
        if bytes.get(i + 8) == Some(&b'-')
            && bytes.get(i + 13) == Some(&b'-')
            && bytes.get(i + 18) == Some(&b'-')
            && bytes.get(i + 23) == Some(&b'-')
            && let Some(slice) = bytes.get(i..i + 36)
            && let Ok(candidate) = std::str::from_utf8(slice)
            && let Ok(id) = Uuid::parse_str(candidate)
        {
            out.insert(id);
            i += 36;
            continue;
        }
        i += 1;
    }
}

fn collect_uuids_normalized(text: &str, out: &mut BTreeSet<Uuid>) {
    if text.as_bytes().contains(&b'\\') || text.as_bytes().contains(&b'&') {
        let normalized = normalize_for_blob_match(text);
        collect_uuids(&normalized, out);
    } else {
        collect_uuids(text, out);
    }
}

/// Decodes a numeric (`&#45;`, `&#x2d;`, `&#X2D;`) or hyphen/slash named character reference
/// starting at `rest` (the bytes immediately after `&`). Returns the decoded char and the
/// number of bytes consumed including the trailing `;`.
fn decode_char_ref(rest: &[u8]) -> Option<(char, usize)> {
    const MAX_REF_BYTES: usize = 16;
    let limit = rest.len().min(MAX_REF_BYTES);
    let semi = rest.get(..limit)?.iter().position(|&b| b == b';')?;
    let entity = std::str::from_utf8(rest.get(..semi)?).ok()?;
    let ch = if let Some(num) = entity.strip_prefix('#') {
        let code = if let Some(hex) = num.strip_prefix(['x', 'X']) {
            if hex.is_empty() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            u32::from_str_radix(hex, 16).ok()?
        } else {
            if num.is_empty() || !num.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            num.parse::<u32>().ok()?
        };
        char::from_u32(code)?
    } else {
        match entity {
            "hyphen" | "dash" => '-',
            "sol" => '/',
            _ => return None,
        }
    };
    Some((ch, semi + 1))
}

/// Removes Markdown backslash escapes and decodes numeric / hyphen / slash character references
/// in a single O(n) pass. Other named references such as `&nbsp;` or `&amp;` are kept literal
/// so unrelated text never keeps an unused image alive.
fn normalize_for_blob_match(text: &str) -> String {
    // Strip backslashes first so `\&#45;` becomes `&#45;` before entity decoding.
    let stripped = if text.as_bytes().contains(&b'\\') {
        std::borrow::Cow::Owned(text.replace('\\', ""))
    } else {
        std::borrow::Cow::Borrowed(text)
    };
    if !stripped.as_bytes().contains(&b'&') {
        return stripped.into_owned();
    }
    let bytes = stripped.as_bytes();
    let mut out = String::with_capacity(bytes.len());
    let mut i = 0;
    while let Some(&b) = bytes.get(i) {
        if b == b'&'
            && let Some(rest) = bytes.get(i + 1..)
            && let Some((ch, consumed)) = decode_char_ref(rest)
        {
            out.push(ch);
            i += 1 + consumed;
            continue;
        }
        let ch = stripped
            .get(i..)
            .and_then(|s| s.chars().next())
            .unwrap_or('\u{FFFD}');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn contains_uuid_ci(text: &str, needle_lower: &str) -> bool {
    let haystack = text.as_bytes();
    let needle = needle_lower.as_bytes();
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack
        .windows(needle.len())
        .any(|window| window.eq_ignore_ascii_case(needle))
}

/// Single matcher used for item texts and comment bodies.
fn text_names_blob(text: &str, needle_lower: &str) -> bool {
    if contains_uuid_ci(text, needle_lower) {
        return true;
    }
    if !text.as_bytes().contains(&b'\\') && !text.as_bytes().contains(&b'&') {
        return false;
    }
    let normalized = normalize_for_blob_match(text);
    contains_uuid_ci(&normalized, needle_lower)
}

/// Whether another pending `work.image_cleanup` for the same org, item, and blob is due later
/// than `now_ms`. Compares against `now_ms` (not this job's `run_at`) so a recovered job defers
/// to a newer pending one and two already-due jobs never skip each other for good. Takes no row
/// locks, so it never waits on another runner-held job row.
async fn superseded_by_later_job(
    conn: &mut PgConnection,
    org_id: Uuid,
    job_id: Uuid,
    item_id: Uuid,
    blob_id: Uuid,
    now_ms: i64,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1 FROM scheduled_jobs
             WHERE org_id = $1
               AND kind = $2
               AND status = 'pending'
               AND id <> $3
               AND lower(payload->>'itemId') = $4
               AND lower(payload->>'blobId') = $5
               AND trunc(extract(epoch FROM run_at) * 1000)::bigint > $6
         )",
    )
    .bind(org_id)
    .bind(WORK_IMAGE_CLEANUP_JOB)
    .bind(job_id)
    .bind(item_id.to_string())
    .bind(blob_id.to_string())
    .bind(now_ms)
    .fetch_one(&mut *conn)
    .await
}

/// Scans comment bodies containing `\` or `&` on `item_id` in bounded pages after the fast SQL
/// check has ruled out plain matches.
async fn comments_name_blob_escaped(
    conn: &mut PgConnection,
    org_id: Uuid,
    item_id: Uuid,
    needle_lower: &str,
) -> Result<bool, sqlx::Error> {
    let mut cursor = Uuid::nil();
    loop {
        let rows: Vec<(Uuid, String)> = sqlx::query_as(
            "SELECT id, body FROM work_comments
             WHERE org_id = $1 AND item_id = $2 AND id > $3
               AND (strpos(body, '\\') > 0 OR strpos(body, '&') > 0)
             ORDER BY id
             LIMIT $4",
        )
        .bind(org_id)
        .bind(item_id)
        .bind(cursor)
        .bind(COMMENT_PAGE_SIZE)
        .fetch_all(&mut *conn)
        .await?;
        let fetched = rows.len();
        for (id, body) in rows {
            if text_names_blob(&body, needle_lower) {
                return Ok(true);
            }
            cursor = id;
        }
        if i64::try_from(fetched).unwrap_or(0) < COMMENT_PAGE_SIZE {
            return Ok(false);
        }
    }
}

fn parse_payload(payload: &Value) -> Result<(Uuid, Uuid), JobError> {
    let object = payload.as_object().ok_or_else(|| {
        JobError::Permanent(
            "work.image_cleanup payload must be {\"itemId\": <uuid>, \"blobId\": <uuid>}"
                .to_owned(),
        )
    })?;
    if object.len() != 2 {
        return Err(JobError::Permanent(
            "work.image_cleanup payload must be {\"itemId\": <uuid>, \"blobId\": <uuid>}"
                .to_owned(),
        ));
    }
    let item_id = object
        .get("itemId")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or_else(|| JobError::Permanent("missing or invalid itemId".to_owned()))?;
    let blob_id = object
        .get("blobId")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or_else(|| JobError::Permanent("missing or invalid blobId".to_owned()))?;
    Ok((item_id, blob_id))
}

async fn restore_work_org(conn: &mut PgConnection, previous: Option<&str>) -> Result<(), JobError> {
    sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
        .bind(previous.unwrap_or(""))
        .execute(&mut *conn)
        .await
        .map_err(retry)?;
    Ok(())
}

/// Runs one `work.image_cleanup` job inside its claiming transaction.
#[derive(Clone, Copy, Debug, Default)]
pub struct WorkImageCleanupHandler;

impl ScheduledJobHandler for WorkImageCleanupHandler {
    fn kind(&self) -> &'static str {
        WORK_IMAGE_CLEANUP_JOB
    }

    fn timeout(&self) -> Duration {
        HANDLER_TIMEOUT
    }

    /// An older server marks this kind `failed` as unknown while it runs after a rollback. Without
    /// recovery the image would stay for good.
    fn recovery(&self) -> Option<RecoveryPolicy> {
        Some(RecoveryPolicy {
            max_age: RECOVERY_MAX_AGE,
        })
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        ctx: &'a JobContext,
    ) -> BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move {
            let (item_id, blob_id) = parse_payload(&job.payload)?;
            let org_id = job.org_id;
            let expected_org = org_id.to_string();

            // `tasks`, `work_comments`, and `work_item_images` enforce RLS on `achilles.work_org`.
            // Verify it took effect so a missing setting never looks like "not named anywhere".
            let previous: Option<String> =
                sqlx::query_scalar("SELECT current_setting('achilles.work_org', true)")
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(retry)?;
            sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
                .bind(&expected_org)
                .execute(&mut *conn)
                .await
                .map_err(retry)?;
            let active_org: Option<String> =
                sqlx::query_scalar("SELECT current_setting('achilles.work_org', true)")
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(retry)?;
            if active_org.as_deref() != Some(expected_org.as_str()) {
                return Err(JobError::Retry(
                    "achilles.work_org setting mismatch".to_owned(),
                ));
            }

            let row: Option<(String, String)> = sqlx::query_as(
                "SELECT description, acceptance
                 FROM tasks
                 WHERE org_id = $1 AND id = $2
                 FOR UPDATE",
            )
            .bind(org_id)
            .bind(item_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(retry)?;
            let Some((description, acceptance)) = row else {
                restore_work_org(conn, previous.as_deref()).await?;
                return Ok(());
            };

            let superseded =
                superseded_by_later_job(&mut *conn, org_id, job.id, item_id, blob_id, ctx.now_ms)
                    .await
                    .map_err(retry)?;
            if superseded {
                restore_work_org(conn, previous.as_deref()).await?;
                return Ok(());
            }

            let needle = blob_id.to_string();
            let in_item_text =
                text_names_blob(&description, &needle) || text_names_blob(&acceptance, &needle);
            if in_item_text {
                restore_work_org(conn, previous.as_deref()).await?;
                return Ok(());
            }

            // `work_comments` has no soft-delete column, so every row is a live comment.
            // `attachment_ids` has no foreign key and can reference a blob from any item in the org;
            // comment bodies are checked only for this item.
            let in_comments_sql: bool = sqlx::query_scalar(
                "SELECT EXISTS (
                     SELECT 1 FROM work_comments
                     WHERE org_id = $1
                       AND (
                           $4 = ANY(attachment_ids)
                           OR (item_id = $2 AND strpos(lower(body), $3) > 0)
                       )
                 )",
            )
            .bind(org_id)
            .bind(item_id)
            .bind(&needle)
            .bind(blob_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(retry)?;
            if in_comments_sql
                || comments_name_blob_escaped(&mut *conn, org_id, item_id, &needle)
                    .await
                    .map_err(retry)?
            {
                restore_work_org(conn, previous.as_deref()).await?;
                return Ok(());
            }

            let deleted = sqlx::query(
                "DELETE FROM work_item_images
                 WHERE org_id = $1 AND item_id = $2 AND blob_id = $3",
            )
            .bind(org_id)
            .bind(item_id)
            .bind(blob_id)
            .execute(&mut *conn)
            .await
            .map_err(retry)?;
            if deleted.rows_affected() == 1 {
                achilles_audit::record(
                    &mut *conn,
                    &AuditEvent {
                        org_id: Some(org_id),
                        actor: Actor::system(),
                        request_id: None,
                        action: "work.item_image_removed".to_owned(),
                        object_type: Some("work_item".to_owned()),
                        object_id: Some(item_id),
                        outcome: Outcome::Succeeded,
                        metadata: json!({ "blobId": blob_id, "reason": "unused" }),
                    },
                )
                .await
                .map_err(audit_error)?;
                achilles_blobs::schedule_blob_reclaim(&mut *conn, org_id, blob_id)
                    .await
                    .map_err(retry)?;
            }

            restore_work_org(conn, previous.as_deref()).await?;
            Ok(())
        })
    }
}

fn retry(err: sqlx::Error) -> JobError {
    JobError::Retry(err.to_string())
}

fn audit_error(err: AuditError) -> JobError {
    match err {
        AuditError::InvalidInput(rule) => JobError::Permanent(rule.to_owned()),
        AuditError::Storage { cause, .. } => JobError::Retry(cause),
    }
}
