//! Manual order ranking (`POST /v1/work-items/{itemId}/rank`).
//!
//! Computes exact PostgreSQL `numeric` midpoints under the organization advisory lock so concurrent
//! moves serialize cleanly and repeated insertions into one gap never run out of digits.
use crate::{Caller, Result, access, begin, conflict, db, denied, invalid, parse_id};
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

/// Request body for `POST /v1/work-items/{itemId}/rank`: exactly one of `beforeId` or `afterId`.
#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RankWorkItem {
    #[serde(default)]
    pub before_id: Option<String>,
    #[serde(default)]
    pub after_id: Option<String>,
}

enum Anchor {
    Before(Uuid),
    After(Uuid),
}

impl Anchor {
    fn id(&self) -> Uuid {
        match *self {
            Self::Before(id) | Self::After(id) => id,
        }
    }

    fn field(&self) -> &'static str {
        match self {
            Self::Before(_) => "/beforeId",
            Self::After(_) => "/afterId",
        }
    }
}

fn parse_anchor(input: &RankWorkItem) -> Result<Anchor> {
    match (input.before_id.as_deref(), input.after_id.as_deref()) {
        (Some(raw), None) => Ok(Anchor::Before(parse_id(raw, "/beforeId")?)),
        (None, Some(raw)) => Ok(Anchor::After(parse_id(raw, "/afterId")?)),
        _ => Err(invalid("/")),
    }
}

/// Moves `item_id` immediately before or after the anchor in the organization's `(rank, id)` order.
/// Does not change `version` or `updated_at` and writes no `work_history` row.
pub async fn rank_item(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    input: RankWorkItem,
) -> Result<()> {
    let anchor = parse_anchor(&input)?;
    let mut tx = begin(pool, caller, true).await?;

    // Order of checks: item readable (404), caller may edit (403), anchor != item (400),
    // anchor readable (404), item not archived / project active (409).
    let state = access::item_access(&mut tx, caller, item_id).await?;
    if caller.is_guest() && !state.is_assigned {
        return Err(denied());
    }
    if anchor.id() == item_id {
        return Err(invalid(anchor.field()));
    }
    access::item(&mut tx, caller, anchor.id(), false).await?;
    if state.is_archived || state.project_state != "active" {
        return Err(conflict());
    }

    let anchor_rank: String =
        sqlx::query_scalar("SELECT rank::text FROM tasks WHERE org_id = $1 AND id = $2")
            .bind(caller.org_id)
            .bind(anchor.id())
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;

    let neighbour: Option<(String, bool)> = match anchor {
        Anchor::Before(anchor_id) => sqlx::query_as(
            "SELECT rank::text, (rank = $3::text::numeric)
                 FROM tasks
                 WHERE org_id = $1 AND id <> $2
                   AND (rank < $3::text::numeric OR (rank = $3::text::numeric AND id < $4))
                 ORDER BY rank DESC, id DESC
                 LIMIT 1",
        )
        .bind(caller.org_id)
        .bind(item_id)
        .bind(&anchor_rank)
        .bind(anchor_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?,
        Anchor::After(anchor_id) => sqlx::query_as(
            "SELECT rank::text, (rank = $3::text::numeric)
                 FROM tasks
                 WHERE org_id = $1 AND id <> $2
                   AND (rank > $3::text::numeric OR (rank = $3::text::numeric AND id > $4))
                 ORDER BY rank ASC, id ASC
                 LIMIT 1",
        )
        .bind(caller.org_id)
        .bind(item_id)
        .bind(&anchor_rank)
        .bind(anchor_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?,
    };

    match neighbour {
        None => {
            let delta = match anchor {
                Anchor::Before(_) => "- 1",
                Anchor::After(_) => "+ 1",
            };
            let sql = format!(
                "UPDATE tasks SET rank = trim_scale($3::text::numeric {delta})
                 WHERE org_id = $1 AND id = $2"
            );
            sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(caller.org_id)
                .bind(item_id)
                .bind(&anchor_rank)
                .execute(&mut *tx)
                .await
                .map_err(db)?;
        }
        Some((neighbour_rank, false)) => {
            // Multiplying by 0.5 in PostgreSQL numeric is exact with no division rounding.
            sqlx::query(
                "UPDATE tasks
                 SET rank = trim_scale(($3::text::numeric + $4::text::numeric) * 0.5)
                 WHERE org_id = $1 AND id = $2",
            )
            .bind(caller.org_id)
            .bind(item_id)
            .bind(&anchor_rank)
            .bind(&neighbour_rank)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        Some((_, true)) => {
            redistribute_equal_run(&mut tx, caller.org_id, item_id, &anchor, &anchor_rank).await?;
        }
    }

    let audit_meta = match anchor {
        Anchor::Before(id) => serde_json::json!({ "beforeId": id }),
        Anchor::After(id) => serde_json::json!({ "afterId": id }),
    };
    caller
        .audit(
            &mut tx,
            "work.item_ranked",
            "work_item",
            item_id,
            audit_meta,
        )
        .await?;

    tx.commit().await.map_err(db)?;
    Ok(())
}

/// Breaks an equal-rank tie when the insertion point lands between two items with identical ranks.
/// Spreads the tied run plus `item_id` strictly between its strict neighbours using exact base-10
/// fractions so `version` and `updated_at` stay untouched and order is exact regardless of UUID.
async fn redistribute_equal_run(
    conn: &mut PgConnection,
    org_id: Uuid,
    item_id: Uuid,
    anchor: &Anchor,
    anchor_rank: &str,
) -> Result<()> {
    let mut tied: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM tasks
         WHERE org_id = $1 AND id <> $2 AND rank = $3::text::numeric
         ORDER BY id ASC",
    )
    .bind(org_id)
    .bind(item_id)
    .bind(anchor_rank)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;

    let pos = tied
        .iter()
        .position(|&id| id == anchor.id())
        .ok_or_else(conflict)?;
    let insert_at = match anchor {
        Anchor::Before(_) => pos,
        Anchor::After(_) => pos + 1,
    };
    tied.insert(insert_at, item_id);

    let lo: String = sqlx::query_scalar(
        "SELECT COALESCE(MAX(rank), $3::text::numeric - 1)::text
         FROM tasks
         WHERE org_id = $1 AND id <> $2 AND rank < $3::text::numeric",
    )
    .bind(org_id)
    .bind(item_id)
    .bind(anchor_rank)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;

    let hi: String = sqlx::query_scalar(
        "SELECT COALESCE(MIN(rank), $3::text::numeric + 1)::text
         FROM tasks
         WHERE org_id = $1 AND id <> $2 AND rank > $3::text::numeric",
    )
    .bind(org_id)
    .bind(item_id)
    .bind(anchor_rank)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;

    // Choose 10^(-digits) strictly smaller than 1 / tied.len() so every i * 10^(-digits) is exact
    // in base-10 numeric and strictly inside (0, 1).
    let digits = decimal_places_for(tied.len());
    let step = format!("0.{}1", "0".repeat(digits - 1));

    for (idx, id) in tied.into_iter().enumerate() {
        let ordinal = i64::try_from(idx + 1).map_err(|_| conflict())?;
        sqlx::query(
            "UPDATE tasks
             SET rank = trim_scale($3::text::numeric + ($4::text::numeric - $3::text::numeric) * $5::numeric * $6::text::numeric)
             WHERE org_id = $1 AND id = $2",
        )
        .bind(org_id)
        .bind(id)
        .bind(&lo)
        .bind(&hi)
        .bind(ordinal)
        .bind(&step)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
    }

    Ok(())
}

fn decimal_places_for(count: usize) -> usize {
    let mut digits = 1usize;
    let mut cap = 10usize;
    while cap <= count {
        digits += 1;
        cap = cap.saturating_mul(10);
    }
    digits
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimal_places_cover_run_length() {
        assert_eq!(decimal_places_for(1), 1);
        assert_eq!(decimal_places_for(9), 1);
        assert_eq!(decimal_places_for(10), 2);
        assert_eq!(decimal_places_for(99), 2);
        assert_eq!(decimal_places_for(100), 3);
    }
}
