//! Follow-up discovery opportunities and standalone work items from metric observations.
use super::{
    metrics::{METRIC_SELECT, MetricRow, can_read_metric},
    non_empty_trimmed, require_active_internal, require_product_contribute,
};
use crate::{
    Caller, Result, access, begin, conflict, db, denied, invalid,
    items::{assignee_checked, project_key_checked},
    missing, parse_id,
    receipt::Receipt,
};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewObservationFollowup {
    pub product_id: Option<String>,
    pub title: String,
    pub owner_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ObservationFollowup {
    pub id: String,
    pub observation_id: String,
    pub target_kind: String,
    pub product_id: Option<String>,
    pub opportunity_id: Option<String>,
    pub work_item_id: Option<String>,
    pub created_by: String,
    pub created_at: String,
}

async fn next_work_key(conn: &mut PgConnection, org_id: Uuid, prefix: &str) -> Result<String> {
    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO work_key_counters(id, org_id, prefix, last_number)
         VALUES($1, $2, $3, 1)
         ON CONFLICT (org_id, prefix) DO UPDATE
         SET last_number = work_key_counters.last_number + 1, updated_at = now()
         RETURNING last_number",
    )
    .bind(Uuid::now_v7())
    .bind(org_id)
    .bind(prefix)
    .fetch_one(conn)
    .await
    .map_err(db)?;
    Ok(format!("{prefix}-{seq}"))
}

pub async fn create_followup(
    pool: &PgPool,
    caller: &Caller,
    observation_id: Uuid,
    key: &str,
    input: NewObservationFollowup,
) -> Result<ObservationFollowup> {
    let mut tx = begin(pool, caller, true).await?;
    let (metric_id, learning): (Uuid, String) = sqlx::query_as(
        "SELECT metric_id, learning FROM metric_observations WHERE org_id=$1 AND id=$2",
    )
    .bind(caller.org_id)
    .bind(observation_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?
    .ok_or_else(missing)?;
    let msql = format!("SELECT {METRIC_SELECT} FROM metrics m WHERE m.org_id=$1 AND m.id=$2");
    let metric: MetricRow = sqlx::query_as(AssertSqlSafe(msql.as_str()))
        .bind(caller.org_id)
        .bind(metric_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    if !can_read_metric(&mut tx, caller, &metric).await? {
        return Err(missing());
    }
    if caller.is_guest() {
        return Err(denied());
    }

    let route = format!("/observations/{observation_id}/follow-ups");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ObservationFollowup>(&mut tx).await? {
        return Ok(saved);
    }

    let title = non_empty_trimmed(&input.title, 160, "/title")?;
    let owner_id = match input.owner_id.as_deref() {
        Some(raw) => {
            let uid = parse_id(raw, "/ownerId")?;
            require_active_internal(&mut tx, caller.org_id, uid, "/ownerId").await?;
            uid
        }
        None => caller.user_id,
    };

    let explicit_product = input
        .product_id
        .as_deref()
        .map(|s| parse_id(s, "/productId"))
        .transpose()?;

    let resolved_product: Option<Uuid> = match explicit_product {
        Some(pid) => {
            require_product_contribute(&mut tx, caller, pid).await?;
            if let Some(fid) = metric.feature_id {
                let f_prod: Uuid =
                    sqlx::query_scalar("SELECT product_id FROM features WHERE org_id=$1 AND id=$2")
                        .bind(caller.org_id)
                        .bind(fid)
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(db)?;
                if f_prod != pid {
                    return Err(conflict());
                }
            } else if let Some(proj_id) = metric.project_id {
                let linked: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM project_products WHERE org_id=$1 AND project_id=$2 AND product_id=$3)",
                )
                .bind(caller.org_id)
                .bind(proj_id)
                .bind(pid)
                .fetch_one(&mut *tx)
                .await
                .map_err(db)?;
                if !linked {
                    return Err(conflict());
                }
            }
            Some(pid)
        }
        None => {
            if let Some(fid) = metric.feature_id {
                let f_prod: Uuid =
                    sqlx::query_scalar("SELECT product_id FROM features WHERE org_id=$1 AND id=$2")
                        .bind(caller.org_id)
                        .bind(fid)
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(db)?;
                require_product_contribute(&mut tx, caller, f_prod).await?;
                Some(f_prod)
            } else if let Some(proj_id) = metric.project_id {
                let linked_sql = format!(
                    "SELECT pp.product_id FROM project_products pp \
                     JOIN products p ON p.org_id=pp.org_id AND p.id=pp.product_id \
                     WHERE pp.org_id=$1 AND pp.project_id=$5 AND NOT p.is_archived AND {}",
                    access::PRODUCT_READ
                );
                let prods: Vec<Uuid> = sqlx::query_scalar(AssertSqlSafe(linked_sql.as_str()))
                    .bind(caller.org_id)
                    .bind(caller.user_id)
                    .bind(caller.is_org_admin())
                    .bind(caller.is_guest())
                    .bind(proj_id)
                    .fetch_all(&mut *tx)
                    .await
                    .map_err(db)?;
                if prods.len() > 1 {
                    return Err(invalid("/productId"));
                }
                prods.first().copied()
            } else {
                None
            }
        }
    };

    let followup_id = Uuid::now_v7();
    let (target_kind, opp_id, work_item_id) = if let Some(pid) = resolved_product {
        let oid = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO opportunities(
                id, org_id, product_id, owner_id, problem, evidence_context, source_summary,
                priority, horizon, stage
             ) VALUES($1,$2,$3,$4,$5,$6,$7,'medium','next','discovery')",
        )
        .bind(oid)
        .bind(caller.org_id)
        .bind(pid)
        .bind(owner_id)
        .bind(&title)
        .bind(&learning)
        .bind(format!("Metric review: {}", metric.name))
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        if let Some(fid) = metric.feature_id {
            sqlx::query(
                "INSERT INTO opportunity_features(id, org_id, product_id, opportunity_id, feature_id)
                 VALUES($1,$2,$3,$4,$5)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(pid)
            .bind(oid)
            .bind(fid)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        if let Some(proj_id) = metric.project_id {
            sqlx::query(
                "INSERT INTO opportunity_projects(id, org_id, opportunity_id, project_id)
                 VALUES($1,$2,$3,$4)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(oid)
            .bind(proj_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        sqlx::query(
            "INSERT INTO observation_followups(
                id, org_id, observation_id, target_kind, destination_key, product_id, opportunity_id, created_by
             ) VALUES($1,$2,$3,'opportunity',$4,$5,$6,$7)",
        )
        .bind(followup_id)
        .bind(caller.org_id)
        .bind(observation_id)
        .bind(pid.to_string())
        .bind(pid)
        .bind(oid)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        ("opportunity", Some(oid), None)
    } else {
        let (task_proj_id, key_prefix) = if let Some(proj_id) = metric.project_id {
            let prefix = project_key_checked(&mut tx, caller, proj_id, true).await?;
            assignee_checked(&mut tx, caller.org_id, owner_id, Some(proj_id), "/ownerId").await?;
            (Some(proj_id), prefix)
        } else {
            (None, "WRK".to_owned())
        };
        let item_key = next_work_key(&mut tx, caller.org_id, &key_prefix).await?;
        let tid = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO tasks(id, org_id, key, title, description, type_key, category, priority, project_id, assignee_id, reporter_id)
             VALUES($1,$2,$3,$4,$5,'task','todo','medium',$6,$7,$8)",
        )
        .bind(tid)
        .bind(caller.org_id)
        .bind(item_key)
        .bind(&title)
        .bind(&learning)
        .bind(task_proj_id)
        .bind(owner_id)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        crate::items::events::emit_item_assigned_if_readable(
            &mut tx,
            caller.org_id,
            tid,
            caller.user_id,
            owner_id,
            1,
        )
        .await?;
        sqlx::query(
            "INSERT INTO observation_followups(
                id, org_id, observation_id, target_kind, destination_key, work_item_id, created_by
             ) VALUES($1,$2,$3,'work_item','standalone',$4,$5)",
        )
        .bind(followup_id)
        .bind(caller.org_id)
        .bind(observation_id)
        .bind(tid)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        ("work_item", None, Some(tid))
    };

    let created_at: String = sqlx::query_scalar(
        "SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM observation_followups WHERE org_id=$1 AND id=$2",
    )
    .bind(caller.org_id)
    .bind(followup_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    let result = ObservationFollowup {
        id: followup_id.to_string(),
        observation_id: observation_id.to_string(),
        target_kind: target_kind.to_owned(),
        product_id: resolved_product.map(|u| u.to_string()),
        opportunity_id: opp_id.map(|u| u.to_string()),
        work_item_id: work_item_id.map(|u| u.to_string()),
        created_by: caller.user_id.to_string(),
        created_at,
    };
    caller
        .audit(
            &mut tx,
            "work.observation_followup_created",
            "observation_followup",
            followup_id,
            serde_json::json!({ "targetKind": target_kind }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
