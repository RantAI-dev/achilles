//! Work-owned links from a work item to a real private Calendar time block.
//! Calendar owns event timing, title, cancellation and access; this table stores only the link,
//! owner, state and durable idempotency metadata.
use crate::{
    Caller, Result, access, begin, conflict, db, denied, invalid, receipt::Receipt,
    resources::links::emit_event,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

const TS_FMT: &str = "YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"";

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewTimeBlock {
    pub expected_version: i64,
    pub starts_at: String,
    pub ends_at: String,
    pub time_zone: String,
    pub title: String,
}

/// Authoritative Calendar fields for one linked event, read through Calendar's own access checks.
#[derive(Debug, Clone)]
pub struct TimeBlockSnapshot {
    pub event_id: String,
    pub organizer_id: String,
    pub title: String,
    pub start_at: String,
    pub end_at: String,
    pub time_zone: String,
    pub cancelled_at: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TimeBlockView {
    pub id: String,
    pub item_id: String,
    pub event_id: String,
    pub status: String,
    pub title: String,
    pub starts_at: String,
    pub ends_at: String,
    pub time_zone: String,
    pub cancelled_at: Option<String>,
    pub version: i64,
    pub source_event_version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct DbRow {
    id: String,
    item_id: String,
    event_id: String,
    organizer_id: String,
    status: String,
    version: i64,
    source_event_version: i64,
    request_hash: String,
    created_at: String,
    updated_at: String,
}

#[derive(Debug, Clone)]
pub struct TimeBlockRow {
    pub id: String,
    pub item_id: String,
    pub event_id: String,
    pub organizer_id: String,
    pub status: String,
    pub version: i64,
    pub source_event_version: i64,
    pub created_at: String,
    pub updated_at: String,
}

impl From<DbRow> for TimeBlockRow {
    fn from(row: DbRow) -> Self {
        let DbRow {
            id,
            item_id,
            event_id,
            organizer_id,
            status,
            version,
            source_event_version,
            request_hash: _,
            created_at,
            updated_at,
        } = row;
        Self {
            id,
            item_id,
            event_id,
            organizer_id,
            status,
            version,
            source_event_version,
            created_at,
            updated_at,
        }
    }
}

impl TimeBlockRow {
    /// Projects the block with live Calendar data, never a stored copy of title or timing.
    #[must_use]
    pub fn view(&self, snapshot: &TimeBlockSnapshot) -> TimeBlockView {
        TimeBlockView {
            id: self.id.clone(),
            item_id: self.item_id.clone(),
            event_id: self.event_id.clone(),
            status: self.status.clone(),
            title: snapshot.title.clone(),
            starts_at: snapshot.start_at.clone(),
            ends_at: snapshot.end_at.clone(),
            time_zone: snapshot.time_zone.clone(),
            cancelled_at: snapshot.cancelled_at.clone(),
            version: self.version,
            source_event_version: self.source_event_version,
            created_at: self.created_at.clone(),
            updated_at: snapshot.updated_at.clone(),
        }
    }
}

pub enum TimeBlockStart {
    Replay(Box<TimeBlockView>),
    Proceed { event_id: Uuid, status: String },
}

fn row_fields() -> String {
    format!(
        "id::text AS id, item_id::text AS item_id, event_id::text AS event_id, \
         organizer_id::text AS organizer_id, status, version, source_event_version, \
         request_hash, \
         to_char(created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at, \
         to_char(updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at"
    )
}

fn request_hash(input: &NewTimeBlock) -> Result<String> {
    let value = serde_json::to_value(input).map_err(|_| invalid("/"))?;
    Ok(hex::encode(Sha256::digest(value.to_string().as_bytes())))
}

fn validate_input(input: &NewTimeBlock) -> Result<()> {
    if input.expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }
    let title = input.title.trim();
    if title.is_empty()
        || title != input.title.as_str()
        || title.chars().count() > 200
        || title.chars().any(char::is_control)
    {
        return Err(invalid("/title"));
    }
    if !achilles_contacts::time_zones::is_valid(&input.time_zone) {
        return Err(invalid("/timeZone"));
    }
    if input.starts_at.is_empty() || input.ends_at <= input.starts_at {
        return Err(invalid("/endsAt"));
    }
    Ok(())
}

fn deterministic_event_id(caller: &Caller, item_id: Uuid, key: &str) -> Uuid {
    let seed = format!(
        "work-time-block\u{0}{}\u{0}{}\u{0}{item_id}\u{0}{key}",
        caller.org_id, caller.user_id
    );
    let digest = Sha256::digest(seed.as_bytes());
    let mut bytes = [0u8; 16];
    for (index, slot) in bytes.iter_mut().enumerate() {
        *slot = digest.get(index).copied().unwrap_or(0);
        if index == 6 {
            *slot = (*slot & 0x0f) | 0x50;
        } else if index == 8 {
            *slot = (*slot & 0x3f) | 0x80;
        }
    }
    Uuid::from_bytes(bytes)
}

async fn load_by_operation(
    conn: &mut sqlx::PgConnection,
    caller: &Caller,
    item_id: Uuid,
    key: &str,
) -> Result<Option<DbRow>> {
    let sql = format!(
        "SELECT {} FROM work_time_blocks \
         WHERE org_id = $1 AND organizer_id = $2 AND item_id = $3 AND operation_key = $4 \
         FOR UPDATE",
        row_fields()
    );
    sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(item_id)
        .bind(key)
        .fetch_optional(conn)
        .await
        .map_err(db)
}

/// Reserves a durable pending block before Calendar is called, or returns an earlier response.
pub async fn begin_time_block(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    key: &str,
    input: NewTimeBlock,
) -> Result<TimeBlockStart> {
    validate_input(&input)?;
    let route = format!("/work-items/{item_id}/time-blocks");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    let hash = request_hash(&input)?;

    let mut tx = begin(pool, caller, true).await?;
    if let Some(view) = receipt.replay::<TimeBlockView>(&mut tx).await? {
        access::item(&mut tx, caller, item_id, false).await?;
        return Ok(TimeBlockStart::Replay(Box::new(view)));
    }
    if caller.is_guest() {
        return Err(denied());
    }

    if let Some(row) = load_by_operation(&mut tx, caller, item_id, key).await? {
        if row.request_hash != hash {
            return Err(conflict());
        }
        access::item(&mut tx, caller, item_id, false).await?;
        let event_id = Uuid::parse_str(&row.event_id).map_err(|_| conflict())?;
        let status = row.status;
        tx.commit().await.map_err(db)?;
        return Ok(TimeBlockStart::Proceed { event_id, status });
    }

    access::item(&mut tx, caller, item_id, true).await?;
    let (version, is_archived): (i64, bool) = sqlx::query_as(
        "SELECT version, is_archived FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if is_archived || version != input.expected_version {
        return Err(conflict());
    }

    let event_id = deterministic_event_id(caller, item_id, key);
    let block_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO work_time_blocks (
            id, org_id, item_id, event_id, organizer_id, status, version, source_event_version,
            operation_key, request_hash
         ) VALUES ($1, $2, $3, $4, $5, 'pending', 1, 1, $6, $7)",
    )
    .bind(block_id)
    .bind(caller.org_id)
    .bind(item_id)
    .bind(event_id)
    .bind(caller.user_id)
    .bind(key)
    .bind(&hash)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    tx.commit().await.map_err(db)?;
    Ok(TimeBlockStart::Proceed {
        event_id,
        status: "pending".to_owned(),
    })
}

/// Removes a pending reservation after Calendar refused the create, leaving no orphan link.
pub async fn discard_pending_time_block(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    key: &str,
    input: &NewTimeBlock,
) -> Result<()> {
    let route = format!("/work-items/{item_id}/time-blocks");
    let _ = Receipt::new(caller, &route, key, input)?;
    let hash = request_hash(input)?;
    let mut tx = begin(pool, caller, true).await?;
    sqlx::query(
        "DELETE FROM work_time_blocks
         WHERE org_id = $1 AND organizer_id = $2 AND item_id = $3
           AND operation_key = $4 AND request_hash = $5 AND status = 'pending'",
    )
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(item_id)
    .bind(key)
    .bind(&hash)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    tx.commit().await.map_err(db)?;
    Ok(())
}

/// Finalizes the block from the authoritative Calendar event and stores the first response.
pub async fn finish_time_block(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    key: &str,
    input: NewTimeBlock,
    snapshot: TimeBlockSnapshot,
) -> Result<TimeBlockView> {
    validate_input(&input)?;
    let route = format!("/work-items/{item_id}/time-blocks");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    let hash = request_hash(&input)?;
    let expected_event_id = deterministic_event_id(caller, item_id, key).to_string();

    let mut tx = begin(pool, caller, true).await?;
    if let Some(view) = receipt.replay::<TimeBlockView>(&mut tx).await? {
        access::item(&mut tx, caller, item_id, false).await?;
        return Ok(view);
    }
    access::item(&mut tx, caller, item_id, false).await?;

    let sql = format!(
        "SELECT {} FROM work_time_blocks \
         WHERE org_id = $1 AND organizer_id = $2 AND item_id = $3 AND operation_key = $4 \
         FOR UPDATE",
        row_fields()
    );
    let row: DbRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(item_id)
        .bind(key)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(conflict)?;
    if row.request_hash != hash
        || row.event_id != snapshot.event_id
        || row.event_id != expected_event_id
        || snapshot.organizer_id != caller.user_id.to_string()
    {
        return Err(conflict());
    }

    let target_status = if snapshot.cancelled_at.is_some() {
        "cancelled"
    } else {
        "active"
    };
    let was_pending = row.status == "pending";
    let block_id = Uuid::parse_str(&row.id).map_err(|_| conflict())?;
    let updated: DbRow = if was_pending || row.status != target_status {
        let sql = format!(
            "UPDATE work_time_blocks
             SET status = $3,
                 version = CASE WHEN status = 'pending' THEN version ELSE version + 1 END,
                 source_event_version = CASE WHEN status = 'pending' THEN source_event_version ELSE source_event_version + 1 END,
                 updated_at = now()
             WHERE org_id = $1 AND id = $2
             RETURNING {}",
            row_fields()
        );
        sqlx::query_as(AssertSqlSafe(sql.as_str()))
            .bind(caller.org_id)
            .bind(block_id)
            .bind(target_status)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?
    } else {
        row
    };

    if was_pending {
        caller
            .audit(
                &mut tx,
                "work.time_block_scheduled",
                "work_time_block",
                block_id,
                serde_json::json!({
                    "itemId": item_id.to_string(),
                    "eventId": snapshot.event_id.clone(),
                }),
            )
            .await?;
        emit_event(
            &mut tx,
            caller.org_id,
            "work_time_block.scheduled",
            "work_time_block",
            block_id,
            serde_json::json!({
                "itemId": item_id.to_string(),
                "eventId": snapshot.event_id.clone(),
            }),
        )
        .await?;
    }

    let view = TimeBlockRow::from(updated).view(&snapshot);
    receipt.save(&mut tx, &view).await?;
    tx.commit().await.map_err(db)?;
    Ok(view)
}

/// Lists only the caller's own non-pending blocks for a readable work item.
pub async fn list_time_blocks(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
) -> Result<Vec<TimeBlockRow>> {
    let mut tx = begin(pool, caller, false).await?;
    access::item(&mut tx, caller, item_id, false).await?;
    let sql = format!(
        "SELECT {} FROM work_time_blocks \
         WHERE org_id = $1 AND item_id = $2 AND organizer_id = $3 AND status <> 'pending' \
         ORDER BY created_at ASC, id ASC",
        row_fields()
    );
    let rows: Vec<DbRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(item_id)
        .bind(caller.user_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(rows.into_iter().map(TimeBlockRow::from).collect())
}

/// Updates the observed Calendar state (for example a cancellation) and bumps the block version.
pub async fn sync_time_block_status(
    pool: &PgPool,
    caller: &Caller,
    block_id: Uuid,
    target_status: &str,
) -> Result<TimeBlockRow> {
    if target_status != "active" && target_status != "cancelled" {
        return Err(invalid("/status"));
    }
    let mut tx = begin(pool, caller, true).await?;
    let sql = format!(
        "SELECT {} FROM work_time_blocks
         WHERE org_id = $1 AND id = $2 AND organizer_id = $3 FOR UPDATE",
        row_fields()
    );
    let row: DbRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(block_id)
        .bind(caller.user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(crate::missing)?;
    if row.status == target_status {
        tx.commit().await.map_err(db)?;
        return Ok(TimeBlockRow::from(row));
    }
    let sql = format!(
        "UPDATE work_time_blocks
         SET status = $2, version = version + 1, source_event_version = source_event_version + 1,
             updated_at = now()
         WHERE org_id = $1 AND id = $3
         RETURNING {}",
        row_fields()
    );
    let updated: DbRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(target_status)
        .bind(block_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    if target_status == "cancelled" {
        caller
            .audit(
                &mut tx,
                "work.time_block_cancelled",
                "work_time_block",
                block_id,
                serde_json::json!({
                    "eventId": updated.event_id.clone(),
                }),
            )
            .await?;
    }
    tx.commit().await.map_err(db)?;
    Ok(TimeBlockRow::from(updated))
}
