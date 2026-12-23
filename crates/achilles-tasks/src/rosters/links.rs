//! Context team links (`GET/POST /v1/{projects|products}/{id}/teams`,
//! `PATCH/DELETE /v1/{projects|products}/{id}/teams/{teamId}`).
use std::collections::HashMap;

use serde_json::json;
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use uuid::Uuid;

use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, invalid, missing, parse_id,
    receipt::Receipt,
    rosters::{
        ContextKind, CreateTeamLink, ExpectedVersionQuery, MAX_RESPONSIBILITY_LEN, TeamLink,
        TeamParticipant, TeamRosterQuery, TeamRosterRow, UpdateTeamLink, batch_open_counts,
        can_manage_context, check_context_access, emit_roster_outbox, lock_team_lead,
        product_item_match_sql, validate_expected_version, validate_participants, validate_text,
        verify_active_team_members,
    },
};

type LinkBaseRow = (Uuid, Uuid, String, String, Uuid, String, Uuid, i64);

/// Batch-fetches active team participants for a slice of `link_ids`, filtered to current active
/// non-guest members of the linked People team.
pub(crate) async fn fetch_active_participants(
    conn: &mut PgConnection,
    org_id: Uuid,
    link_ids: &[Uuid],
) -> Result<HashMap<Uuid, Vec<TeamParticipant>>> {
    if link_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(Uuid, Uuid, String)> = sqlx::query_as(
        "SELECT wtp.link_id, wtp.user_id, wtp.role_label
         FROM work_team_participants wtp
         JOIN work_team_links l ON l.org_id = wtp.org_id AND l.id = wtp.link_id
         JOIN team_members tm ON tm.org_id = l.org_id AND tm.team_id = l.team_id AND tm.user_id = wtp.user_id
         JOIN org_members om ON om.org_id = tm.org_id AND om.user_id = tm.user_id
         JOIN users u ON u.id = om.user_id
         WHERE wtp.org_id = $1
           AND wtp.link_id = ANY($2)
           AND om.deactivated_at IS NULL
           AND om.role <> 'guest'
           AND u.status = 'active'
         ORDER BY wtp.link_id ASC, wtp.user_id ASC",
    )
    .bind(org_id)
    .bind(link_ids)
    .fetch_all(conn)
    .await
    .map_err(db)?;

    let mut grouped: HashMap<Uuid, Vec<TeamParticipant>> = HashMap::new();
    for (link_id, user_id, role_label) in rows {
        grouped.entry(link_id).or_default().push(TeamParticipant {
            user_id: user_id.to_string(),
            role_label,
        });
    }
    Ok(grouped)
}

/// Resolves active contact and caller's own role label from the filtered active participants list.
pub(crate) fn resolve_contact_and_my_role(
    raw_contact_id: Uuid,
    caller_user_id: Uuid,
    participants: &[TeamParticipant],
) -> (Option<String>, bool, Option<String>) {
    let contact_str = raw_contact_id.to_string();
    let caller_str = caller_user_id.to_string();
    let contact_active = participants.iter().any(|p| p.user_id == contact_str);
    let contact_id = contact_active.then_some(contact_str);
    let has_missing_contact = !contact_active;
    let my_role_label = participants
        .iter()
        .find(|p| p.user_id == caller_str)
        .map(|p| p.role_label.clone());
    (contact_id, has_missing_contact, my_role_label)
}

async fn load_single_link(
    conn: &mut PgConnection,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    link_id: Uuid,
) -> Result<TeamLink> {
    let row: LinkBaseRow = sqlx::query_as(
        "SELECT l.id, l.team_id, t.name, t.handle, t.lead_id, l.responsibility, l.contact_id, l.version
         FROM work_team_links l
         JOIN teams t ON t.org_id = l.org_id AND t.id = l.team_id
         WHERE l.org_id = $1 AND l.id = $2 AND l.ended_at IS NULL",
    )
    .bind(caller.org_id)
    .bind(link_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db)?
    .ok_or_else(missing)?;

    let (
        id,
        team_id,
        team_name,
        team_handle,
        team_lead_id,
        responsibility,
        raw_contact_id,
        version,
    ) = row;
    let mut participants_map = fetch_active_participants(conn, caller.org_id, &[id]).await?;
    let participants = participants_map.remove(&id).unwrap_or_default();
    let (contact_id, has_missing_contact, my_role_label) =
        resolve_contact_and_my_role(raw_contact_id, caller.user_id, &participants);
    let open_counts = batch_open_counts(conn, caller, &[team_id], Some((kind, context_id))).await?;
    let open_count = open_counts.get(&team_id).copied().unwrap_or(0);
    let can_manage_participation = can_manage_context(conn, caller, kind, context_id).await?;
    let can_manage_members = caller.is_org_admin() || team_lead_id == caller.user_id;

    Ok(TeamLink {
        id: id.to_string(),
        team_id: team_id.to_string(),
        team_name,
        team_handle,
        responsibility,
        contact_id,
        has_missing_contact,
        participants,
        my_role_label,
        open_count,
        version,
        can_manage_participation,
        can_manage_members,
    })
}

/// Lists either linked teams (default) or `source=workOnly` unlinked item-owning teams for a context.
pub async fn list_team_links(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    query: TeamRosterQuery,
) -> Result<Page<TeamRosterRow>> {
    let source = match query.source.as_deref() {
        None | Some("linked") => false,
        Some("workOnly") => true,
        Some(_) => return Err(invalid("source")),
    };
    let page = PageQuery {
        limit: query.limit,
        cursor: query.cursor,
    };
    let (cursor, limit) = page.bounds()?;

    let mut tx = begin(pool, caller, false).await?;
    check_context_access(&mut tx, caller, kind, context_id, false).await?;
    let can_manage_participation = can_manage_context(&mut tx, caller, kind, context_id).await?;
    let col = kind.column();

    if source {
        let read_sql = access::item_read();
        let ctx_match = match kind {
            ContextKind::Project => {
                "w.project_id = $5 AND COALESCE(tp.state, 'active') <> 'archived'".to_owned()
            }
            ContextKind::Product => format!(
                "{} AND COALESCE(tp.state, 'active') <> 'archived'",
                product_item_match_sql("$5")
            ),
        };
        let sql = format!(
            "SELECT t.id, t.name, t.handle, t.lead_id
             FROM teams t
             WHERE t.org_id = $1
               AND t.id > $6
               AND NOT EXISTS(
                   SELECT 1 FROM work_team_links l
                   WHERE l.org_id = $1 AND l.{col} = $5 AND l.team_id = t.id AND l.ended_at IS NULL
               )
               AND EXISTS(
                   SELECT 1 FROM tasks w
                   LEFT JOIN task_projects tp ON tp.org_id = w.org_id AND tp.id = w.project_id
                   WHERE w.org_id = $1 AND w.team_id = t.id AND {ctx_match} AND {read_sql}
               )
             ORDER BY t.id ASC
             LIMIT $7"
        );
        let rows: Vec<(Uuid, String, String, Uuid)> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.is_guest())
            .bind(context_id)
            .bind(cursor)
            .bind(limit + 1)
            .fetch_all(&mut *tx)
            .await
            .map_err(db)?;

        let team_ids: Vec<Uuid> = rows.iter().map(|(tid, ..)| *tid).collect();
        let open_counts =
            batch_open_counts(&mut tx, caller, &team_ids, Some((kind, context_id))).await?;

        let out: Vec<TeamRosterRow> = rows
            .into_iter()
            .map(|(tid, name, handle, lead_id)| TeamRosterRow {
                id: None,
                team_id: tid.to_string(),
                team_name: name,
                team_handle: handle,
                is_linked: false,
                responsibility: String::new(),
                contact_id: None,
                has_missing_contact: false,
                participants: Vec::new(),
                my_role_label: None,
                open_count: open_counts.get(&tid).copied().unwrap_or(0),
                version: None,
                can_manage_participation,
                can_manage_members: caller.is_org_admin() || lead_id == caller.user_id,
            })
            .collect();
        return Ok(Page::new(out, limit, |row| row.team_id.clone()));
    }

    let sql = format!(
        "SELECT l.id, l.team_id, t.name, t.handle, t.lead_id, l.responsibility, l.contact_id, l.version
         FROM work_team_links l
         JOIN teams t ON t.org_id = l.org_id AND t.id = l.team_id
         WHERE l.org_id = $1 AND l.{col} = $2 AND l.ended_at IS NULL AND l.id > $3
         ORDER BY l.id ASC
         LIMIT $4"
    );
    let rows: Vec<LinkBaseRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(context_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;

    let link_ids: Vec<Uuid> = rows.iter().map(|(id, ..)| *id).collect();
    let team_ids: Vec<Uuid> = rows.iter().map(|(_, tid, ..)| *tid).collect();
    let mut participants_map = fetch_active_participants(&mut tx, caller.org_id, &link_ids).await?;
    let open_counts =
        batch_open_counts(&mut tx, caller, &team_ids, Some((kind, context_id))).await?;

    let out: Vec<TeamRosterRow> = rows
        .into_iter()
        .map(
            |(id, tid, name, handle, lead_id, responsibility, raw_contact_id, version)| {
                let participants = participants_map.remove(&id).unwrap_or_default();
                let (contact_id, has_missing_contact, my_role_label) =
                    resolve_contact_and_my_role(raw_contact_id, caller.user_id, &participants);
                TeamRosterRow {
                    id: Some(id.to_string()),
                    team_id: tid.to_string(),
                    team_name: name,
                    team_handle: handle,
                    is_linked: true,
                    responsibility,
                    contact_id,
                    has_missing_contact,
                    participants,
                    my_role_label,
                    open_count: open_counts.get(&tid).copied().unwrap_or(0),
                    version: Some(version),
                    can_manage_participation,
                    can_manage_members: caller.is_org_admin() || lead_id == caller.user_id,
                }
            },
        )
        .collect();

    Ok(Page::new(out, limit, |row| {
        row.id.clone().unwrap_or_else(|| row.team_id.clone())
    }))
}

/// Inserts a new team participation link inside an already-open serialized Work write transaction.
pub async fn link_team_in_tx(
    conn: &mut PgConnection,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    input: &CreateTeamLink,
) -> Result<TeamLink> {
    check_context_access(conn, caller, kind, context_id, true).await?;
    let team_id = parse_id(&input.team_id, "/teamId")?;
    let responsibility = validate_text(
        &input.responsibility,
        MAX_RESPONSIBILITY_LEN,
        "/responsibility",
    )?;
    let (contact_id, participants) = validate_participants(&input.contact_id, &input.participants)?;

    let _ = lock_team_lead(conn, caller.org_id, team_id).await?;
    verify_active_team_members(conn, caller.org_id, team_id, &participants).await?;

    let link_id = Uuid::now_v7();
    let (project_id, product_id) = match kind {
        ContextKind::Project => (Some(context_id), None),
        ContextKind::Product => (None, Some(context_id)),
    };
    sqlx::query(
        "INSERT INTO work_team_links(id, org_id, project_id, product_id, team_id, responsibility, contact_id, version)
         VALUES($1, $2, $3, $4, $5, $6, $7, 1)",
    )
    .bind(link_id)
    .bind(caller.org_id)
    .bind(project_id)
    .bind(product_id)
    .bind(team_id)
    .bind(&responsibility)
    .bind(contact_id)
    .execute(&mut *conn)
    .await
    .map_err(db)?;

    for (user_id, role_label) in &participants {
        sqlx::query(
            "INSERT INTO work_team_participants(id, org_id, link_id, user_id, role_label)
             VALUES($1, $2, $3, $4, $5)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(link_id)
        .bind(user_id)
        .bind(role_label)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
    }

    let snapshot = json!({
        "action": "linked",
        "contextType": kind.as_str(),
        "contextId": context_id.to_string(),
        "teamId": team_id.to_string(),
        "responsibility": responsibility,
        "contactId": contact_id.to_string(),
        "participants": participants
            .iter()
            .map(|(uid, role)| json!({ "userId": uid.to_string(), "roleLabel": role }))
            .collect::<Vec<_>>(),
    });
    sqlx::query(
        "INSERT INTO work_roster_history(id, org_id, actor_id, link_id, version, snapshot)
         VALUES($1, $2, $3, $4, 1, $5)",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(link_id)
    .bind(sqlx::types::Json(&snapshot))
    .execute(&mut *conn)
    .await
    .map_err(db)?;

    let meta = json!({
        "contextType": kind.as_str(),
        "contextId": context_id.to_string(),
        "teamId": team_id.to_string(),
        "version": 1,
    });
    caller
        .audit(
            &mut *conn,
            "work.team_linked",
            "work_team_link",
            link_id,
            meta.clone(),
        )
        .await?;
    emit_roster_outbox(
        &mut *conn,
        caller.org_id,
        "team.participation_changed",
        "work_team_link",
        link_id,
        meta,
    )
    .await?;

    load_single_link(conn, caller, kind, context_id, link_id).await
}

/// Links an existing People team to a project or product with `Idempotency-Key` replay safety.
pub async fn link_team(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    key: &str,
    input: CreateTeamLink,
) -> Result<TeamLink> {
    let mut tx = begin(pool, caller, true).await?;
    let route = format!("{}/{context_id}/teams", kind.route_prefix());
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<TeamLink>(&mut tx).await? {
        check_context_access(&mut tx, caller, kind, context_id, false).await?;
        let saved_team_id = parse_id(&saved.team_id, "teamId")?;
        let _ = lock_team_lead(&mut tx, caller.org_id, saved_team_id).await?;
        return Ok(saved);
    }

    let result = link_team_in_tx(&mut tx, caller, kind, context_id, &input).await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Replaces local participation fields (responsibility, contact, participants) on an active link.
pub async fn update_team_link(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    team_id: Uuid,
    input: UpdateTeamLink,
) -> Result<TeamLink> {
    let mut tx = begin(pool, caller, true).await?;
    check_context_access(&mut tx, caller, kind, context_id, true).await?;
    if let Some(ref body_team_id) = input.team_id
        && parse_id(body_team_id, "/teamId")? != team_id
    {
        return Err(invalid("/teamId"));
    }
    let expected_version =
        validate_expected_version(Some(input.expected_version), "/expectedVersion")?;
    let responsibility = validate_text(
        &input.responsibility,
        MAX_RESPONSIBILITY_LEN,
        "/responsibility",
    )?;
    let (contact_id, participants) = validate_participants(&input.contact_id, &input.participants)?;

    let _ = lock_team_lead(&mut tx, caller.org_id, team_id).await?;

    let col = kind.column();
    let lock_sql = format!(
        "SELECT id, version FROM work_team_links
         WHERE org_id = $1 AND {col} = $2 AND team_id = $3 AND ended_at IS NULL
         FOR UPDATE"
    );
    let (link_id, current_version): (Uuid, i64) = sqlx::query_as(AssertSqlSafe(lock_sql.as_str()))
        .bind(caller.org_id)
        .bind(context_id)
        .bind(team_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(missing)?;

    if current_version != expected_version {
        return Err(conflict());
    }
    verify_active_team_members(&mut tx, caller.org_id, team_id, &participants).await?;

    let new_version = current_version + 1;
    let updated = sqlx::query(
        "UPDATE work_team_links
         SET responsibility = $1, contact_id = $2, version = $3, updated_at = now()
         WHERE org_id = $4 AND id = $5 AND version = $6 AND ended_at IS NULL",
    )
    .bind(&responsibility)
    .bind(contact_id)
    .bind(new_version)
    .bind(caller.org_id)
    .bind(link_id)
    .bind(current_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    sqlx::query("DELETE FROM work_team_participants WHERE org_id = $1 AND link_id = $2")
        .bind(caller.org_id)
        .bind(link_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;

    for (user_id, role_label) in &participants {
        sqlx::query(
            "INSERT INTO work_team_participants(id, org_id, link_id, user_id, role_label)
             VALUES($1, $2, $3, $4, $5)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(link_id)
        .bind(user_id)
        .bind(role_label)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    let snapshot = json!({
        "action": "updated",
        "contextType": kind.as_str(),
        "contextId": context_id.to_string(),
        "teamId": team_id.to_string(),
        "responsibility": responsibility,
        "contactId": contact_id.to_string(),
        "participants": participants
            .iter()
            .map(|(uid, role)| json!({ "userId": uid.to_string(), "roleLabel": role }))
            .collect::<Vec<_>>(),
    });
    sqlx::query(
        "INSERT INTO work_roster_history(id, org_id, actor_id, link_id, version, snapshot)
         VALUES($1, $2, $3, $4, $5, $6)",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(link_id)
    .bind(new_version)
    .bind(sqlx::types::Json(&snapshot))
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let meta = json!({
        "contextType": kind.as_str(),
        "contextId": context_id.to_string(),
        "teamId": team_id.to_string(),
        "version": new_version,
    });
    caller
        .audit(
            &mut tx,
            "work.team_participation_updated",
            "work_team_link",
            link_id,
            meta.clone(),
        )
        .await?;
    emit_roster_outbox(
        &mut tx,
        caller.org_id,
        "team.participation_changed",
        "work_team_link",
        link_id,
        meta,
    )
    .await?;

    let result = load_single_link(&mut tx, caller, kind, context_id, link_id).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

/// Soft-ends one team link (`ended_at = now()`) without touching People teams, items, or ACLs.
pub async fn unlink_team(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    team_id: Uuid,
    query: ExpectedVersionQuery,
) -> Result<()> {
    let expected_version = validate_expected_version(query.expected_version, "expectedVersion")?;
    let mut tx = begin(pool, caller, true).await?;
    check_context_access(&mut tx, caller, kind, context_id, true).await?;

    let col = kind.column();
    let lock_sql = format!(
        "SELECT id, version, responsibility, contact_id FROM work_team_links
         WHERE org_id = $1 AND {col} = $2 AND team_id = $3 AND ended_at IS NULL
         FOR UPDATE"
    );
    let (link_id, current_version, responsibility, contact_id): (Uuid, i64, String, Uuid) =
        sqlx::query_as(AssertSqlSafe(lock_sql.as_str()))
            .bind(caller.org_id)
            .bind(context_id)
            .bind(team_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(missing)?;

    if current_version != expected_version {
        return Err(conflict());
    }

    let previous_participants: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT user_id, role_label FROM work_team_participants
         WHERE org_id = $1 AND link_id = $2 ORDER BY user_id ASC",
    )
    .bind(caller.org_id)
    .bind(link_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?;

    let new_version = current_version + 1;
    let updated = sqlx::query(
        "UPDATE work_team_links
         SET ended_at = now(), version = $1, updated_at = now()
         WHERE org_id = $2 AND id = $3 AND version = $4 AND ended_at IS NULL",
    )
    .bind(new_version)
    .bind(caller.org_id)
    .bind(link_id)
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
        "teamId": team_id.to_string(),
        "responsibility": responsibility,
        "contactId": contact_id.to_string(),
        "participants": previous_participants
            .iter()
            .map(|(uid, role)| json!({ "userId": uid.to_string(), "roleLabel": role }))
            .collect::<Vec<_>>(),
    });
    sqlx::query(
        "INSERT INTO work_roster_history(id, org_id, actor_id, link_id, version, snapshot)
         VALUES($1, $2, $3, $4, $5, $6)",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(link_id)
    .bind(new_version)
    .bind(sqlx::types::Json(&snapshot))
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let meta = json!({
        "contextType": kind.as_str(),
        "contextId": context_id.to_string(),
        "teamId": team_id.to_string(),
        "version": new_version,
    });
    caller
        .audit(
            &mut tx,
            "work.team_unlinked",
            "work_team_link",
            link_id,
            meta.clone(),
        )
        .await?;
    emit_roster_outbox(
        &mut tx,
        caller.org_id,
        "team.participation_changed",
        "work_team_link",
        link_id,
        meta,
    )
    .await?;

    tx.commit().await.map_err(db)?;
    Ok(())
}
