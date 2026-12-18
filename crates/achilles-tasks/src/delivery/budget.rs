//! Project budgets in integer minor units with single-currency enforcement and atomic payments.
use super::{Money, require_budget_access, validate_currency, validate_text};
use crate::{Caller, Result, begin, conflict, db, invalid, missing, receipt::Receipt};
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBudget {
    pub project_id: String,
    pub budget: Money,
    pub spent: Money,
    pub committed: Money,
    pub remaining: Money,
    pub is_overrun: bool,
    pub version: i64,
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpsertBudget {
    pub expected_version: Option<i64>,
    pub budget: Money,
    pub spent: Money,
    pub committed: Money,
    pub note: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordBudgetPayment {
    pub expected_version: i64,
    pub payment: Money,
    pub reduce_committed_amount: Option<i64>,
    pub note: Option<String>,
}

#[derive(sqlx::FromRow)]
struct BudgetRow {
    project_id: String,
    currency: String,
    budget_minor: i64,
    spent_minor: i64,
    committed_minor: i64,
    version: i64,
    updated_at: String,
}

fn to_budget(row: BudgetRow) -> Result<ProjectBudget> {
    let remaining = row
        .budget_minor
        .checked_sub(row.spent_minor)
        .and_then(|v| v.checked_sub(row.committed_minor))
        .ok_or_else(|| invalid("/budget/amount"))?;
    Ok(ProjectBudget {
        project_id: row.project_id,
        budget: Money {
            amount: row.budget_minor,
            currency: row.currency.clone(),
        },
        spent: Money {
            amount: row.spent_minor,
            currency: row.currency.clone(),
        },
        committed: Money {
            amount: row.committed_minor,
            currency: row.currency.clone(),
        },
        remaining: Money {
            amount: remaining,
            currency: row.currency,
        },
        is_overrun: remaining < 0,
        version: row.version,
        updated_at: row.updated_at,
    })
}

pub(crate) async fn load_budget_row(
    conn: &mut PgConnection,
    org_id: Uuid,
    project_id: Uuid,
) -> Result<Option<ProjectBudget>> {
    let row: Option<BudgetRow> = sqlx::query_as(
        "SELECT project_id::text, currency, budget_minor, spent_minor, committed_minor, version,
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at
         FROM project_budgets WHERE org_id = $1 AND project_id = $2",
    )
    .bind(org_id)
    .bind(project_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?;
    row.map(to_budget).transpose()
}

pub async fn get_budget(pool: &PgPool, caller: &Caller, project_id: Uuid) -> Result<ProjectBudget> {
    let mut tx = begin(pool, caller, false).await?;
    let _ = require_budget_access(&mut tx, caller, project_id, false).await?;
    load_budget_row(&mut tx, caller.org_id, project_id)
        .await?
        .ok_or_else(missing)
}

pub async fn upsert_budget(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    input: UpsertBudget,
) -> Result<ProjectBudget> {
    let mut tx = begin(pool, caller, true).await?;
    let _ = require_budget_access(&mut tx, caller, project_id, true).await?;

    let currency = validate_currency(&input.budget.currency, "/budget/currency")?;
    let spent_currency = validate_currency(&input.spent.currency, "/spent/currency")?;
    let committed_currency = validate_currency(&input.committed.currency, "/committed/currency")?;
    if currency != spent_currency || currency != committed_currency {
        return Err(invalid("/spent/currency"));
    }
    if input.budget.amount < 0 {
        return Err(invalid("/budget/amount"));
    }
    if input.spent.amount < 0 {
        return Err(invalid("/spent/amount"));
    }
    if input.committed.amount < 0 {
        return Err(invalid("/committed/amount"));
    }
    let _ = input
        .budget
        .amount
        .checked_sub(input.spent.amount)
        .and_then(|v| v.checked_sub(input.committed.amount))
        .ok_or_else(|| invalid("/budget/amount"))?;
    let note = match input.note.as_deref() {
        Some(n) => validate_text(n, "/note", 1, 500)?,
        None => String::new(),
    };

    let existing: Option<(String, i64)> = sqlx::query_as(
        "SELECT currency, version FROM project_budgets WHERE org_id = $1 AND project_id = $2",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;

    match existing {
        None => {
            if let Some(ev) = input.expected_version
                && ev != 0
            {
                return Err(conflict());
            }
            sqlx::query(
                "INSERT INTO project_budgets(id, org_id, project_id, currency, budget_minor, spent_minor, committed_minor)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(project_id)
            .bind(&currency)
            .bind(input.budget.amount)
            .bind(input.spent.amount)
            .bind(input.committed.amount)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        Some((existing_currency, current_version)) => {
            if existing_currency != currency || input.expected_version != Some(current_version) {
                return Err(conflict());
            }
            let updated = sqlx::query(
                "UPDATE project_budgets
                 SET budget_minor = $4, spent_minor = $5, committed_minor = $6,
                     version = version + 1, updated_at = now()
                 WHERE org_id = $1 AND project_id = $2 AND version = $3",
            )
            .bind(caller.org_id)
            .bind(project_id)
            .bind(current_version)
            .bind(input.budget.amount)
            .bind(input.spent.amount)
            .bind(input.committed.amount)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            if updated.rows_affected() != 1 {
                return Err(conflict());
            }
        }
    }

    sqlx::query(
        "INSERT INTO project_budget_entries(
            id, org_id, project_id, kind, currency, amount_minor, note, actor_id
         ) VALUES ($1, $2, $3, 'set', $4, $5, $6, $7)",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(project_id)
    .bind(&currency)
    .bind(input.budget.amount)
    .bind(&note)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let result = load_budget_row(&mut tx, caller.org_id, project_id)
        .await?
        .ok_or_else(missing)?;
    caller
        .audit(
            &mut tx,
            "work.project_budget_updated",
            "project",
            project_id,
            serde_json::json!({}),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Atomically records an invoice payment: reduces committed and increases spent in one transaction.
pub async fn record_budget_payment(
    pool: &PgPool,
    caller: &Caller,
    project_id: Uuid,
    key: &str,
    input: RecordBudgetPayment,
) -> Result<ProjectBudget> {
    let mut tx = begin(pool, caller, true).await?;
    let _ = require_budget_access(&mut tx, caller, project_id, true).await?;

    let route = format!("/projects/{project_id}/budget/payments");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ProjectBudget>(&mut tx).await? {
        return Ok(saved);
    }

    let currency = validate_currency(&input.payment.currency, "/payment/currency")?;
    if input.payment.amount <= 0 {
        return Err(invalid("/payment/amount"));
    }
    let note = match input.note.as_deref() {
        Some(n) => validate_text(n, "/note", 1, 500)?,
        None => String::new(),
    };

    let current: Option<(String, i64, i64, i64, i64)> = sqlx::query_as(
        "SELECT currency, budget_minor, spent_minor, committed_minor, version
         FROM project_budgets WHERE org_id = $1 AND project_id = $2",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let (existing_currency, _budget_minor, spent_minor, committed_minor, version) =
        current.ok_or_else(missing)?;
    if existing_currency != currency || version != input.expected_version {
        return Err(conflict());
    }

    let reduce_committed = match input.reduce_committed_amount {
        Some(v) => {
            if v < 0 || v > committed_minor {
                return Err(invalid("/reduceCommittedAmount"));
            }
            v
        }
        None => input.payment.amount.min(committed_minor),
    };
    let next_spent = spent_minor
        .checked_add(input.payment.amount)
        .ok_or_else(|| invalid("/payment/amount"))?;
    let next_committed = committed_minor
        .checked_sub(reduce_committed)
        .ok_or_else(|| invalid("/reduceCommittedAmount"))?;

    let updated = sqlx::query(
        "UPDATE project_budgets
         SET spent_minor = $4, committed_minor = $5, version = version + 1, updated_at = now()
         WHERE org_id = $1 AND project_id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(project_id)
    .bind(input.expected_version)
    .bind(next_spent)
    .bind(next_committed)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    sqlx::query(
        "INSERT INTO project_budget_entries(
            id, org_id, project_id, kind, currency, amount_minor,
            committed_delta_minor, spent_delta_minor, note, actor_id
         ) VALUES ($1, $2, $3, 'payment', $4, $5, $6, $7, $8, $9)",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(project_id)
    .bind(&currency)
    .bind(input.payment.amount)
    .bind(-reduce_committed)
    .bind(input.payment.amount)
    .bind(&note)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let result = load_budget_row(&mut tx, caller.org_id, project_id)
        .await?
        .ok_or_else(missing)?;
    caller
        .audit(
            &mut tx,
            "work.project_budget_payment_recorded",
            "project",
            project_id,
            serde_json::json!({}),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
