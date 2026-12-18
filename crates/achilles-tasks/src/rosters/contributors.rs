//! Direct individual contributors on a project or product without creating a team or altering People.
use serde_json::json;
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

use crate::{
    Caller, Page, PageQuery, Result, begin, conflict, db, missing, parse_id,
    receipt::Receipt,
    rosters::{
        ContextKind, ContributorRow, CreateContributor, ExpectedVersionQuery, MAX_ROLE_LABEL_LEN,
        UpdateContributor, can_manage_context, check_context_access, emit_roster_outbox,
        validate_expected_version, validate_text, verify_active_internal_member,
    },
};

async fn load_contributor(
    conn: &mut PgConnection,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    contributor_id: Uuid,
) -> Result<ContributorRow> {
    let (id, user_id, display_name, role_label, version): (Uuid, Uuid, String, String, i64) =
        sqlx::query_as(
            "SELECT c.id, c.user_id, u.display_name, c.role_label, c.version
             FROM work_contributors c
             JOIN users u ON u.id = c.user_id
             WHERE c.org_id = $1 AND c.id = $2 AND c.ended_at IS NULL",
        )
        .bind(caller.org_id)
        .bind(contributor_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;
    let can_manage_participation = can_manage_context(conn, caller, kind, context_id).await?;
    Ok(ContributorRow {
        id: id.to_string(),
        user_id: user_id.to_string(),
        display_name,
        role_label,
        version,
        can_manage_participation,
    })
}

/// Lists active direct individual contributors for a project or product.
pub async fn list_contributors(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    page: PageQuery,
) -> Result<Page<ContributorRow>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    check_context_access(&mut tx, caller, kind, context_id, false).await?;
    let can_manage_participation = can_manage_context(&mut tx, caller, kind, context_id).await?;
    let col = kind.column();

    let sql = format!(
        "SELECT c.id, c.user_id, u.display_name, c.role_label, c.version
         FROM work_contributors c
         JOIN org_members om ON om.org_id = c.org_id AND om.user_id = c.user_id
         JOIN users u ON u.id = om.user_id
         WHERE c.org_id = $1
           AND c.{col} = $2
           AND c.ended_at IS NULL
           AND c.id > $3
           AND om.deactivated_at IS NULL
           AND om.role <> 'guest'
           AND u.status = 'active'
         ORDER BY c.id ASC
         LIMIT $4"
    );
    let rows: Vec<(Uuid, Uuid, String, String, i64)> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(context_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;

    let out: Vec<ContributorRow> = rows
        .into_iter()
        .map(
            |(id, user_id, display_name, role_label, version)| ContributorRow {
                id: id.to_string(),
                user_id: user_id.to_string(),
                display_name,
                role_label,
                version,
                can_manage_participation,
            },
        )
        .collect();
    Ok(Page::new(out, limit, |row| row.id.clone()))
}

/// Adds one active internal member as a direct contributor without changing People teams.
pub async fn add_contributor(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    key: &str,
    input: CreateContributor,
) -> Result<ContributorRow> {
    let mut tx = begin(pool, caller, true).await?;
    let route = format!("{}/{context_id}/contributors", kind.route_prefix());
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ContributorRow>(&mut tx).await? {
        check_context_access(&mut tx, caller, kind, context_id, false).await?;
        return Ok(saved);
    }

    check_context_access(&mut tx, caller, kind, context_id, true).await?;
    let user_id = parse_id(&input.user_id, "/userId")?;
    let role_label = validate_text(&input.role_label, MAX_ROLE_LABEL_LEN, "/roleLabel")?;
    verify_active_internal_member(&mut tx, caller.org_id, user_id, "/userId").await?;

    let contributor_id = Uuid::now_v7();
    let (project_id, product_id) = match kind {
        ContextKind::Project => (Some(context_id), None),
        ContextKind::Product => (None, Some(context_id)),
    };
    sqlx::query(
        "INSERT INTO work_contributors(id, org_id, project_id, product_id, user_id, role_label, version)
         VALUES($1, $2, $3, $4, $5, $6, 1)",
    )
    .bind(contributor_id)
    .bind(caller.org_id)
    .bind(project_id)
    .bind(product_id)
    .bind(user_id)
    .bind(&role_label)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let snapshot = json!({
        "action": "linked",
        "contextType": kind.as_str(),
        "contextId": context_id.to_string(),
        "userId": user_id.to_string(),
        "roleLabel": role_label,
    });
    sqlx::query(
        "INSERT INTO work_roster_history(id, org_id, actor_id, contributor_id, version, snapshot)
         VALUES($1, $2, $3, $4, 1, $5)",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(contributor_id)
    .bind(sqlx::types::Json(&snapshot))
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let meta = json!({
        "contextType": kind.as_str(),
        "contextId": context_id.to_string(),
        "userId": user_id.to_string(),
        "version": 1,
    });
    caller
        .audit(
            &mut tx,
            "work.contributor_added",
            "work_contributor",
            contributor_id,
            meta.clone(),
        )
        .await?;
    emit_roster_outbox(
        &mut tx,
        caller.org_id,
        "team.contributor_changed",
        "work_contributor",
        contributor_id,
        meta,
    )
    .await?;

    let result = load_contributor(&mut tx, caller, kind, context_id, contributor_id).await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Updates a direct contributor's local role label with optimistic concurrency (`expectedVersion`).
pub async fn update_contributor(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    user_id: Uuid,
    input: UpdateContributor,
) -> Result<ContributorRow> {
    let expected_version =
        validate_expected_version(Some(input.expected_version), "/expectedVersion")?;
    let role_label = validate_text(&input.role_label, MAX_ROLE_LABEL_LEN, "/roleLabel")?;
    let mut tx = begin(pool, caller, true).await?;
    check_context_access(&mut tx, caller, kind, context_id, true).await?;

    let col = kind.column();
    let lock_sql = format!(
        "SELECT id, version FROM work_contributors
         WHERE org_id = $1 AND {col} = $2 AND user_id = $3 AND ended_at IS NULL
         FOR UPDATE"
    );
    let (contributor_id, current_version): (Uuid, i64) =
        sqlx::query_as(AssertSqlSafe(lock_sql.as_str()))
            .bind(caller.org_id)
            .bind(context_id)
            .bind(user_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;

    if current_version != expected_version {
        return Err(conflict());
    }
    verify_active_internal_member(&mut tx, caller.org_id, user_id, "userId").await?;

    let new_version = current_version + 1;
    let updated = sqlx::query(
        "UPDATE work_contributors
         SET role_label = $1, version = $2, updated_at = now()
         WHERE org_id = $3 AND id = $4 AND version = $5 AND ended_at IS NULL",
    )
    .bind(&role_label)
    .bind(new_version)
    .bind(caller.org_id)
    .bind(contributor_id)
    .bind(current_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    let snapshot = json!({
        "action": "updated",
        "contextType": kind.as_str(),
        "contextId": context_id.to_string(),
        "userId": user_id.to_string(),
        "roleLabel": role_label,
    });
    sqlx::query(
        "INSERT INTO work_roster_history(id, org_id, actor_id, contributor_id, version, snapshot)
         VALUES($1, $2, $3, $4, $5, $6)",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(contributor_id)
    .bind(new_version)
    .bind(sqlx::types::Json(&snapshot))
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let meta = json!({
        "contextType": kind.as_str(),
        "contextId": context_id.to_string(),
        "userId": user_id.to_string(),
        "version": new_version,
    });
    caller
        .audit(
            &mut tx,
            "work.contributor_updated",
            "work_contributor",
            contributor_id,
            meta.clone(),
        )
        .await?;
    emit_roster_outbox(
        &mut tx,
        caller.org_id,
        "team.contributor_changed",
        "work_contributor",
        contributor_id,
        meta,
    )
    .await?;

    let result = load_contributor(&mut tx, caller, kind, context_id, contributor_id).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Soft-ends a direct contributor row (`ended_at = now()`) while preserving People and history.
pub async fn remove_contributor(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    user_id: Uuid,
    query: ExpectedVersionQuery,
) -> Result<()> {
    let expected_version = validate_expected_version(query.expected_version, "expectedVersion")?;
    let mut tx = begin(pool, caller, true).await?;
    check_context_access(&mut tx, caller, kind, context_id, true).await?;

    let col = kind.column();
    let lock_sql = format!(
        "SELECT id, version, role_label FROM work_contributors
         WHERE org_id = $1 AND {col} = $2 AND user_id = $3 AND ended_at IS NULL
         FOR UPDATE"
    );
    let (contributor_id, current_version, role_label): (Uuid, i64, String) =
        sqlx::query_as(AssertSqlSafe(lock_sql.as_str()))
            .bind(caller.org_id)
            .bind(context_id)
            .bind(user_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;

    if current_version != expected_version {
        return Err(conflict());
    }

    let new_version = current_version + 1;
    let updated = sqlx::query(
        "UPDATE work_contributors
         SET ended_at = now(), version = $1, updated_at = now()
         WHERE org_id = $2 AND id = $3 AND version = $4 AND ended_at IS NULL",
    )
    .bind(new_version)
    .bind(caller.org_id)
    .bind(contributor_id)
    .bind(current_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    let snapshot = json!({
        "action": "removed",
        "contextType": kind.as_str(),
        "contextId": context_id.to_string(),
        "userId": user_id.to_string(),
        "roleLabel": role_label,
    });
    sqlx::query(
        "INSERT INTO work_roster_history(id, org_id, actor_id, contributor_id, version, snapshot)
         VALUES($1, $2, $3, $4, $5, $6)",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(contributor_id)
    .bind(new_version)
    .bind(sqlx::types::Json(&snapshot))
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let meta = json!({
        "contextType": kind.as_str(),
        "contextId": context_id.to_string(),
        "userId": user_id.to_string(),
        "version": new_version,
    });
    caller
        .audit(
            &mut tx,
            "work.contributor_removed",
            "work_contributor",
            contributor_id,
            meta.clone(),
        )
        .await?;
    emit_roster_outbox(
        &mut tx,
        caller.org_id,
        "team.contributor_changed",
        "work_contributor",
        contributor_id,
        meta,
    )
    .await?;

    tx.commit().await.map_err(db)?;
    Ok(())
}
