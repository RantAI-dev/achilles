//! Personal overlays never create Calendar events or change the source.
use crate::{Caller, Result, access, begin, db, invalid};
use sqlx::PgPool;
use uuid::Uuid;

pub async fn calendar_source(
    pool: &PgPool,
    caller: &Caller,
    kind: &str,
    id: Uuid,
    change: Option<bool>,
) -> Result<bool> {
    let mut tx = begin(pool, caller, change.is_some()).await?;
    // An actor can always discard their own preference after losing read access.
    match kind {
        "product" | "project" | "item" if change == Some(false) => (),
        "item" => access::item(&mut tx, caller, id, false).await?,
        "project" => access::project(&mut tx, caller, id, false).await?,
        "product" => access::product(&mut tx, caller, id, false).await?,
        _ => return Err(invalid("kind")),
    }
    let Some(enabled) = change else {
        return sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM work_calendar_sources WHERE org_id=$1 AND user_id=$2 AND kind=$3 AND source_id=$4)")
            .bind(caller.org_id).bind(caller.user_id).bind(kind).bind(id)
            .fetch_one(&mut *tx).await.map_err(db);
    };
    let command = if enabled {
        sqlx::query(
            "INSERT INTO work_calendar_sources(org_id,user_id,kind,source_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        )
    } else {
        sqlx::query(
            "DELETE FROM work_calendar_sources WHERE org_id=$1 AND user_id=$2 AND kind=$3 AND source_id=$4",
        )
    };
    let changed = command
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(kind)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(db)?
        .rows_affected();
    if changed > 0 {
        caller
            .audit(
                &mut tx,
                "work.calendar_preference_changed",
                kind,
                id,
                serde_json::json!({"enabled":enabled}),
            )
            .await?;
    }
    tx.commit().await.map_err(db)?;
    Ok(enabled)
}
