//! Work team directory queries (`mine`, focus, search), team contexts, person role profiles,
//! personal pins, workflow settings, and transactional post-create composition.
use std::collections::HashMap;

use serde_json::json;
use sqlx::{AssertSqlSafe, PgConnection, PgPool, types::Json};
use uuid::Uuid;

use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, denied, invalid, missing,
    parse_id,
    rosters::{
        ContextKind, CreateTeamLink, CreatedWorkTeam, MAX_RESPONSIBILITY_LEN, MAX_ROLE_LABEL_LEN,
        PersonRoleRow, TeamContextRow, TeamParticipantInput, TeamSettings, TeamStageLabels,
        UpdateTeamSettings, WorkTeamInitialAssignment, WorkTeamInitialContext,
        WorkTeamSettingsInput, WorkTeamSummary, WorkTeamsQuery, batch_open_counts,
        check_context_access, decode_name_cursor, default_team_settings, encode_name_cursor,
        escape_ilike,
        links::{fetch_active_participants, link_team_in_tx, resolve_contact_and_my_role},
        lock_team_lead, product_item_match_sql, validate_expected_version, validate_settings_input,
        validate_text, verify_active_internal_member,
    },
};

type WorkTeamQueryRow = (
    Uuid,
    String,
    String,
    String,
    Uuid,
    i64,
    bool,
    bool,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<Json<TeamStageLabels>>,
    Option<i64>,
);

type TeamContextDbRow = (
    Uuid,
    String,
    Uuid,
    String,
    Option<String>,
    String,
    Uuid,
    bool,
    i64,
    bool,
);

type PersonRoleDbRow = (
    Uuid,
    String,
    Uuid,
    String,
    Option<Uuid>,
    Option<String>,
    String,
    Option<String>,
    bool,
);

/// Lists People teams enriched with caller-visible Work counts, pin status, and settings.
/// Supports `mine=true`, `projectId` or `productId` focus, `q` search on name/handle, and keyset paging.
pub async fn list_work_teams(
    pool: &PgPool,
    caller: &Caller,
    query: WorkTeamsQuery,
) -> Result<Page<WorkTeamSummary>> {
    if caller.is_guest() {
        return Err(denied());
    }
    if query.project_id.is_some() && query.product_id.is_some() {
        return Err(invalid("projectId"));
    }
    let limit = query.limit.unwrap_or(50).min(100);
    if limit == 0 {
        return Err(invalid("limit"));
    }
    let limit = i64::from(limit);
    let cursor = query
        .cursor
        .as_deref()
        .map(decode_name_cursor)
        .transpose()?;

    let focus = if let Some(ref raw) = query.project_id {
        Some((ContextKind::Project, parse_id(raw, "projectId")?))
    } else if let Some(ref raw) = query.product_id {
        Some((ContextKind::Product, parse_id(raw, "productId")?))
    } else {
        None
    };

    let mut tx = begin(pool, caller, false).await?;
    if let Some((kind, focus_id)) = focus {
        check_context_access(&mut tx, caller, kind, focus_id, false).await?;
    }

    let mine_only = query.mine.unwrap_or(false);
    let search_pattern = query
        .q
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("%{}%", escape_ilike(s)));

    let read_sql = access::item_read();
    let focus_filter = match focus {
        Some((ContextKind::Project, _)) => format!(
            "AND (
                EXISTS(SELECT 1 FROM work_team_links l
                       WHERE l.org_id = $1 AND l.project_id = $5 AND l.team_id = t.id AND l.ended_at IS NULL)
                OR EXISTS(SELECT 1 FROM tasks w
                          JOIN task_projects tp ON tp.org_id = w.org_id AND tp.id = w.project_id
                          WHERE w.org_id = $1 AND w.project_id = $5 AND w.team_id = t.id
                            AND tp.state <> 'archived' AND {read_sql})
            )"
        ),
        Some((ContextKind::Product, _)) => {
            let match_sql = product_item_match_sql("$5");
            format!(
                "AND (
                    EXISTS(SELECT 1 FROM work_team_links l
                           WHERE l.org_id = $1 AND l.product_id = $5 AND l.team_id = t.id AND l.ended_at IS NULL)
                    OR EXISTS(SELECT 1 FROM tasks w
                              LEFT JOIN task_projects tp ON tp.org_id = w.org_id AND tp.id = w.project_id
                              WHERE w.org_id = $1 AND w.team_id = t.id
                                AND COALESCE(tp.state, 'active') <> 'archived'
                                AND {match_sql} AND {read_sql})
                )"
            )
        }
        None => "AND ($5::uuid IS NULL)".to_owned(),
    };

    let sql = format!(
        "SELECT
            t.id, t.handle, t.name, t.description, t.lead_id,
            (SELECT COUNT(DISTINCT tm.user_id)::bigint
             FROM team_members tm
             JOIN org_members om ON om.org_id = tm.org_id AND om.user_id = tm.user_id
             JOIN users u ON u.id = om.user_id
             WHERE tm.org_id = t.org_id AND tm.team_id = t.id
               AND om.deactivated_at IS NULL AND u.status IN ('active', 'invited')) AS member_count,
            (t.lead_id = $2 OR EXISTS(
                SELECT 1 FROM team_members tm
                WHERE tm.org_id = t.org_id AND tm.team_id = t.id AND tm.user_id = $2
            )) AS is_member,
            EXISTS(
                SELECT 1 FROM work_team_pins wp
                WHERE wp.org_id = t.org_id AND wp.user_id = $2 AND wp.team_id = t.id
            ) AS is_pinned,
            s.template, s.default_view, s.default_type_id, s.stages, s.version
         FROM teams t
         LEFT JOIN work_team_settings s ON s.org_id = t.org_id AND s.team_id = t.id
         WHERE t.org_id = $1
           AND ($3::boolean IS NOT NULL AND $4::boolean IS NOT NULL)
           AND (NOT $6::boolean OR t.lead_id = $2
                OR EXISTS(SELECT 1 FROM team_members tm WHERE tm.org_id = t.org_id AND tm.team_id = t.id AND tm.user_id = $2)
                OR EXISTS(SELECT 1 FROM work_team_pins wp WHERE wp.org_id = t.org_id AND wp.user_id = $2 AND wp.team_id = t.id))
           AND ($7::text IS NULL OR t.name ILIKE $7 ESCAPE '\\' OR t.handle ILIKE $7 ESCAPE '\\')
           AND ($8::text IS NULL OR (lower(t.name), t.name, t.id) > (lower($8), $8, $9))
           {focus_filter}
         ORDER BY lower(t.name) ASC, t.name ASC, t.id ASC
         LIMIT $10"
    );

    let (cursor_name, cursor_id) = match cursor {
        Some((name, id)) => (Some(name), Some(id)),
        None => (None, None),
    };
    let rows: Vec<WorkTeamQueryRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(focus.map(|(_, id)| id))
        .bind(mine_only)
        .bind(search_pattern)
        .bind(cursor_name)
        .bind(cursor_id)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;

    let team_ids: Vec<Uuid> = rows.iter().map(|r| r.0).collect();
    let context_counts = batch_visible_context_counts(&mut tx, caller, &team_ids).await?;
    let open_counts = batch_open_counts(&mut tx, caller, &team_ids, focus).await?;

    let out: Vec<WorkTeamSummary> = rows
        .into_iter()
        .map(
            |(
                id,
                handle,
                name,
                description,
                lead_id,
                member_count,
                is_member,
                is_pinned,
                template,
                default_view,
                default_type_id,
                stages,
                version,
            )| {
                let settings = match (template, default_view, default_type_id, stages, version) {
                    (Some(t), Some(v), Some(dt), Some(Json(st)), Some(ver)) => TeamSettings {
                        team_id: id.to_string(),
                        template: t,
                        default_view: v,
                        default_type_id: dt,
                        stages: st,
                        version: ver,
                    },
                    _ => default_team_settings(id),
                };
                let can_manage = caller.is_org_admin() || lead_id == caller.user_id;
                WorkTeamSummary {
                    id: id.to_string(),
                    handle,
                    name,
                    description,
                    lead_id: lead_id.to_string(),
                    member_count,
                    context_count: context_counts.get(&id).copied().unwrap_or(0),
                    open_count: open_counts.get(&id).copied().unwrap_or(0),
                    is_member,
                    is_pinned,
                    settings,
                    can_manage_members: can_manage,
                    can_manage_workflow: can_manage,
                }
            },
        )
        .collect();

    Ok(Page::new(out, limit, |row| {
        encode_name_cursor(&row.name, &row.id)
    }))
}

async fn batch_visible_context_counts(
    conn: &mut PgConnection,
    caller: &Caller,
    team_ids: &[Uuid],
) -> Result<HashMap<Uuid, i64>> {
    if team_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let sql = format!(
        "SELECT l.team_id, COUNT(*)::bigint
         FROM work_team_links l
         WHERE l.org_id = $1
           AND l.team_id = ANY($5)
           AND l.ended_at IS NULL
           AND (
             (l.project_id IS NOT NULL AND EXISTS(
                 SELECT 1 FROM task_projects p WHERE p.org_id = $1 AND p.id = l.project_id AND {}
             ))
             OR (l.product_id IS NOT NULL AND EXISTS(
                 SELECT 1 FROM products p WHERE p.org_id = $1 AND p.id = l.product_id AND {}
             ))
           )
         GROUP BY l.team_id",
        access::PROJECT_READ,
        access::PRODUCT_READ
    );
    let rows: Vec<(Uuid, i64)> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(team_ids)
        .fetch_all(conn)
        .await
        .map_err(db)?;
    Ok(rows.into_iter().collect())
}

/// Lists all caller-visible project and product contexts linked to a canonical People team.
pub async fn list_team_contexts(
    pool: &PgPool,
    caller: &Caller,
    team_id: Uuid,
    page: PageQuery,
) -> Result<Page<TeamContextRow>> {
    if caller.is_guest() {
        return Err(denied());
    }
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    let _ = lock_team_lead(&mut tx, caller.org_id, team_id).await?;

    let sql = format!(
        "SELECT
            l.id,
            CASE WHEN l.project_id IS NOT NULL THEN 'project' ELSE 'product' END AS context_type,
            COALESCE(l.project_id, l.product_id) AS context_id,
            COALESCE(tp.name, pr.name) AS name,
            tp.key,
            l.responsibility,
            l.contact_id,
            CASE WHEN l.project_id IS NOT NULL THEN tp.state = 'archived' ELSE pr.is_archived END AS is_archived,
            l.version,
            CASE WHEN l.project_id IS NOT NULL THEN
                (tp.state = 'active' AND (tp.lead_id = $2 OR $3 OR (tp.visibility <> 'private' AND EXISTS(
                    SELECT 1 FROM teams ot WHERE ot.org_id = $1 AND ot.id = tp.owner_team_id AND ot.lead_id = $2
                ))))
            ELSE
                ((NOT pr.is_archived) AND (pr.owner_id = $2 OR $3))
            END AS can_manage_participation
         FROM work_team_links l
         LEFT JOIN task_projects tp ON tp.org_id = l.org_id AND tp.id = l.project_id
         LEFT JOIN products pr ON pr.org_id = l.org_id AND pr.id = l.product_id
         WHERE l.org_id = $1
           AND l.team_id = $5
           AND l.ended_at IS NULL
           AND l.id > $6
           AND (
             (l.project_id IS NOT NULL AND EXISTS(
                 SELECT 1 FROM task_projects p WHERE p.org_id = $1 AND p.id = l.project_id AND {}
             ))
             OR (l.product_id IS NOT NULL AND EXISTS(
                 SELECT 1 FROM products p WHERE p.org_id = $1 AND p.id = l.product_id AND {}
             ))
           )
         ORDER BY l.id ASC
         LIMIT $7",
        access::PROJECT_READ,
        access::PRODUCT_READ
    );

    let rows: Vec<TeamContextDbRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(team_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;

    let link_ids: Vec<Uuid> = rows.iter().map(|r| r.0).collect();
    let mut participants_map = fetch_active_participants(&mut tx, caller.org_id, &link_ids).await?;

    let mut out = Vec::with_capacity(rows.len());
    for (
        id,
        context_type,
        context_id,
        name,
        key,
        responsibility,
        raw_contact_id,
        is_archived,
        version,
        can_manage_participation,
    ) in rows
    {
        let participants = participants_map.remove(&id).unwrap_or_default();
        let participant_count = i64::try_from(participants.len()).unwrap_or(0);
        let (contact_id, has_missing_contact, my_role_label) =
            resolve_contact_and_my_role(raw_contact_id, caller.user_id, &participants);
        let kind = if context_type == "project" {
            ContextKind::Project
        } else {
            ContextKind::Product
        };
        let open_counts =
            batch_open_counts(&mut tx, caller, &[team_id], Some((kind, context_id))).await?;
        let open_count = open_counts.get(&team_id).copied().unwrap_or(0);

        out.push(TeamContextRow {
            id: id.to_string(),
            context_type,
            context_id: context_id.to_string(),
            name,
            key,
            team_id: team_id.to_string(),
            responsibility,
            contact_id,
            has_missing_contact,
            participant_count,
            my_role_label,
            open_count,
            is_archived,
            version,
            can_manage_participation,
        });
    }

    Ok(Page::new(out, limit, |row| row.id.clone()))
}

/// Lists all caller-visible roles (both via People teams and Individual contributions) for a person.
/// Returns 404 when the person is not in the caller's organization, and empty when deactivated.
pub async fn list_person_roles(
    pool: &PgPool,
    caller: &Caller,
    user_id: Uuid,
    page: PageQuery,
) -> Result<Page<PersonRoleRow>> {
    if caller.is_guest() {
        return Err(denied());
    }
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;

    let Some(membership) =
        achilles_contacts::find_membership(&mut *tx, caller.org_id, user_id).await?
    else {
        return Err(missing());
    };
    if membership.status != achilles_contacts::MembershipStatus::Active {
        return Ok(Page {
            data: Vec::new(),
            next_cursor: None,
        });
    }

    let sql = format!(
        "SELECT id, context_type, context_id, name, team_id, team_name, role_label, responsibility, is_individual
         FROM (
           SELECT
             wtp.id,
             CASE WHEN l.project_id IS NOT NULL THEN 'project' ELSE 'product' END AS context_type,
             COALESCE(l.project_id, l.product_id) AS context_id,
             COALESCE(tp.name, pr.name) AS name,
             l.team_id AS team_id,
             t.name AS team_name,
             wtp.role_label,
             l.responsibility AS responsibility,
             false AS is_individual
           FROM work_team_participants wtp
           JOIN work_team_links l ON l.org_id = wtp.org_id AND l.id = wtp.link_id AND l.ended_at IS NULL
           JOIN team_members tm ON tm.org_id = l.org_id AND tm.team_id = l.team_id AND tm.user_id = wtp.user_id
           JOIN teams t ON t.org_id = l.org_id AND t.id = l.team_id
           LEFT JOIN task_projects tp ON tp.org_id = l.org_id AND tp.id = l.project_id
           LEFT JOIN products pr ON pr.org_id = l.org_id AND pr.id = l.product_id
           WHERE wtp.org_id = $1
             AND wtp.user_id = $5
             AND (
               (l.project_id IS NOT NULL AND EXISTS(
                   SELECT 1 FROM task_projects p WHERE p.org_id = $1 AND p.id = l.project_id AND {proj}
               ))
               OR (l.product_id IS NOT NULL AND EXISTS(
                   SELECT 1 FROM products p WHERE p.org_id = $1 AND p.id = l.product_id AND {prod}
               ))
             )
           UNION ALL
           SELECT
             c.id,
             CASE WHEN c.project_id IS NOT NULL THEN 'project' ELSE 'product' END AS context_type,
             COALESCE(c.project_id, c.product_id) AS context_id,
             COALESCE(tp.name, pr.name) AS name,
             NULL::uuid AS team_id,
             NULL::text AS team_name,
             c.role_label,
             NULL::text AS responsibility,
             true AS is_individual
           FROM work_contributors c
           LEFT JOIN task_projects tp ON tp.org_id = c.org_id AND tp.id = c.project_id
           LEFT JOIN products pr ON pr.org_id = c.org_id AND pr.id = c.product_id
           WHERE c.org_id = $1
             AND c.user_id = $5
             AND c.ended_at IS NULL
             AND (
               (c.project_id IS NOT NULL AND EXISTS(
                   SELECT 1 FROM task_projects p WHERE p.org_id = $1 AND p.id = c.project_id AND {proj}
               ))
               OR (c.product_id IS NOT NULL AND EXISTS(
                   SELECT 1 FROM products p WHERE p.org_id = $1 AND p.id = c.product_id AND {prod}
               ))
             )
         ) roles
         WHERE roles.id > $6
         ORDER BY roles.id ASC
         LIMIT $7",
        proj = access::PROJECT_READ,
        prod = access::PRODUCT_READ
    );

    let rows: Vec<PersonRoleDbRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(caller.is_org_admin())
        .bind(caller.is_guest())
        .bind(user_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;

    let out: Vec<PersonRoleRow> = rows
        .into_iter()
        .map(
            |(
                id,
                context_type,
                context_id,
                name,
                team_id,
                team_name,
                role_label,
                responsibility,
                is_individual,
            )| PersonRoleRow {
                id: id.to_string(),
                context_type,
                context_id: context_id.to_string(),
                name,
                team_id: team_id.map(|u| u.to_string()),
                team_name,
                role_label,
                responsibility,
                is_individual,
            },
        )
        .collect();

    Ok(Page::new(out, limit, |row| row.id.clone()))
}

/// Idempotently pins a team for the authenticated caller (`PUT /v1/me/work-team-pins/{teamId}`).
pub async fn pin_team(pool: &PgPool, caller: &Caller, team_id: Uuid) -> Result<()> {
    if caller.is_guest() {
        return Err(denied());
    }
    let mut tx = begin(pool, caller, true).await?;
    let _ = lock_team_lead(&mut tx, caller.org_id, team_id).await?;

    let res = sqlx::query(
        "INSERT INTO work_team_pins(id, org_id, team_id, user_id)
         VALUES($1, $2, $3, $4)
         ON CONFLICT (org_id, user_id, team_id) DO NOTHING",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(team_id)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    if res.rows_affected() > 0 {
        caller
            .audit(
                &mut tx,
                "work.team_pinned",
                "team",
                team_id,
                json!({ "teamId": team_id.to_string() }),
            )
            .await?;
    }
    tx.commit().await.map_err(db)?;
    Ok(())
}

/// Idempotently unpins a team for the authenticated caller (`DELETE /v1/me/work-team-pins/{teamId}`).
pub async fn unpin_team(pool: &PgPool, caller: &Caller, team_id: Uuid) -> Result<()> {
    if caller.is_guest() {
        return Err(denied());
    }
    let mut tx = begin(pool, caller, true).await?;
    let _ = lock_team_lead(&mut tx, caller.org_id, team_id).await?;

    let res = sqlx::query(
        "DELETE FROM work_team_pins WHERE org_id = $1 AND user_id = $2 AND team_id = $3",
    )
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(team_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    if res.rows_affected() > 0 {
        caller
            .audit(
                &mut tx,
                "work.team_unpinned",
                "team",
                team_id,
                json!({ "teamId": team_id.to_string() }),
            )
            .await?;
    }
    tx.commit().await.map_err(db)?;
    Ok(())
}

/// Fetches a team's Work workflow settings, returning the default Custom preset (`version: 1`)
/// when no explicit row has been saved yet.
pub async fn get_settings(pool: &PgPool, caller: &Caller, team_id: Uuid) -> Result<TeamSettings> {
    if caller.is_guest() {
        return Err(denied());
    }
    let mut tx = begin(pool, caller, false).await?;
    let _ = lock_team_lead(&mut tx, caller.org_id, team_id).await?;

    let row: Option<(String, String, String, Json<TeamStageLabels>, i64)> = sqlx::query_as(
        "SELECT template, default_view, default_type_id, stages, version
         FROM work_team_settings
         WHERE org_id = $1 AND team_id = $2",
    )
    .bind(caller.org_id)
    .bind(team_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;

    Ok(match row {
        Some((template, default_view, default_type_id, Json(stages), version)) => TeamSettings {
            team_id: team_id.to_string(),
            template,
            default_view,
            default_type_id,
            stages,
            version,
        },
        None => default_team_settings(team_id),
    })
}

/// Updates a team's Work workflow settings (`PATCH /v1/work-teams/{teamId}/settings`).
/// Requires workflow manager authority (org owner/admin or team lead) and matching `expectedVersion`.
pub async fn update_settings(
    pool: &PgPool,
    caller: &Caller,
    team_id: Uuid,
    input: UpdateTeamSettings,
) -> Result<TeamSettings> {
    if caller.is_guest() {
        return Err(denied());
    }
    let expected_version =
        validate_expected_version(Some(input.expected_version), "/expectedVersion")?;
    let (template, default_view, default_type_id, stages) = validate_settings_input(
        &input.template,
        &input.default_view,
        input.default_type_id.as_deref(),
        input.stages,
        "",
    )?;

    let mut tx = begin(pool, caller, true).await?;
    let lead_id = lock_team_lead(&mut tx, caller.org_id, team_id).await?;
    if !caller.is_org_admin() && lead_id != caller.user_id {
        return Err(denied());
    }

    let existing: Option<(Uuid, i64)> = sqlx::query_as(
        "SELECT id, version FROM work_team_settings
         WHERE org_id = $1 AND team_id = $2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(team_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;

    let new_version = match existing {
        Some((row_id, current_version)) => {
            if current_version != expected_version {
                return Err(conflict());
            }
            let next_version = current_version + 1;
            let updated = sqlx::query(
                "UPDATE work_team_settings
                 SET template = $1, default_view = $2, default_type_id = $3, stages = $4,
                     version = $5, updated_at = now()
                 WHERE org_id = $6 AND id = $7 AND version = $8",
            )
            .bind(&template)
            .bind(&default_view)
            .bind(&default_type_id)
            .bind(Json(&stages))
            .bind(next_version)
            .bind(caller.org_id)
            .bind(row_id)
            .bind(current_version)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            if updated.rows_affected() != 1 {
                return Err(conflict());
            }
            next_version
        }
        None => {
            if expected_version != 1 {
                return Err(conflict());
            }
            sqlx::query(
                "INSERT INTO work_team_settings(id, org_id, team_id, template, default_view, default_type_id, stages, version)
                 VALUES($1, $2, $3, $4, $5, $6, $7, 2)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(team_id)
            .bind(&template)
            .bind(&default_view)
            .bind(&default_type_id)
            .bind(Json(&stages))
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            2
        }
    };

    caller
        .audit(
            &mut tx,
            "work.team_settings_updated",
            "team",
            team_id,
            json!({
                "teamId": team_id.to_string(),
                "template": template,
                "defaultView": default_view,
                "version": new_version,
            }),
        )
        .await?;
    tx.commit().await.map_err(db)?;

    Ok(TeamSettings {
        team_id: team_id.to_string(),
        template,
        default_view,
        default_type_id,
        stages,
        version: new_version,
    })
}

/// Runs the Work-owned half of `POST /v1/work-teams` inside the same ACID transaction that
/// inserted the canonical People team, roster, and ReBAC tuples: persists settings, optionally
/// creates the initial context link (lead as `"Team lead"` / `"Delivery"`), and optionally
/// assigns a work item with `expectedVersion` and edit-access checks.
pub async fn attach_after_team_create(
    conn: &mut PgConnection,
    caller: &Caller,
    team_id: Uuid,
    lead_id: Uuid,
    settings_input: WorkTeamSettingsInput,
    context: Option<WorkTeamInitialContext>,
    assignment: Option<WorkTeamInitialAssignment>,
) -> Result<CreatedWorkTeam> {
    let (template, default_view, default_type_id, stages) = validate_settings_input(
        &settings_input.template,
        &settings_input.default_view,
        settings_input.default_type_id.as_deref(),
        settings_input.stages,
        "/settings",
    )?;

    sqlx::query(
        "INSERT INTO work_team_settings(id, org_id, team_id, template, default_view, default_type_id, stages, version)
         VALUES($1, $2, $3, $4, $5, $6, $7, 1)",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(team_id)
    .bind(&template)
    .bind(&default_view)
    .bind(&default_type_id)
    .bind(Json(&stages))
    .execute(&mut *conn)
    .await
    .map_err(db)?;

    let link_id = if let Some(ctx) = context {
        let kind = match ctx.kind.as_str() {
            "project" => ContextKind::Project,
            "product" => ContextKind::Product,
            _ => return Err(invalid("/context/kind")),
        };
        let context_id = parse_id(&ctx.id, "/context/id")?;
        verify_active_internal_member(conn, caller.org_id, lead_id, "/team/leadId").await?;
        let responsibility = match ctx.responsibility.as_deref() {
            Some(raw) => validate_text(raw, MAX_RESPONSIBILITY_LEN, "/context/responsibility")?,
            None => "Delivery".to_owned(),
        };
        let lead_role = match ctx.lead_role_label.as_deref() {
            Some(raw) => validate_text(raw, MAX_ROLE_LABEL_LEN, "/context/leadRoleLabel")?,
            None => "Team lead".to_owned(),
        };
        let link = link_team_in_tx(
            conn,
            caller,
            kind,
            context_id,
            &CreateTeamLink {
                team_id: team_id.to_string(),
                responsibility,
                contact_id: lead_id.to_string(),
                participants: vec![TeamParticipantInput {
                    user_id: lead_id.to_string(),
                    role_label: lead_role,
                }],
            },
        )
        .await?;
        Some(link.id)
    } else {
        None
    };

    let item_id = if let Some(assign) = assignment {
        let parsed_item_id = parse_id(&assign.item_id, "/assignment/itemId")?;
        let expected_version = validate_expected_version(
            Some(assign.expected_version),
            "/assignment/expectedVersion",
        )?;
        access::item(conn, caller, parsed_item_id, true).await?;
        let updated = sqlx::query(
            "UPDATE tasks
             SET team_id = $1, team_detached = false, version = version + 1, updated_at = now()
             WHERE org_id = $2 AND id = $3 AND version = $4 AND NOT is_archived",
        )
        .bind(team_id)
        .bind(caller.org_id)
        .bind(parsed_item_id)
        .bind(expected_version)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
        if updated.rows_affected() != 1 {
            return Err(conflict());
        }
        caller
            .audit(
                conn,
                "work.item_team_assigned",
                "task",
                parsed_item_id,
                json!({
                    "itemId": parsed_item_id.to_string(),
                    "teamId": team_id.to_string(),
                    "version": expected_version + 1,
                }),
            )
            .await?;
        Some(parsed_item_id.to_string())
    } else {
        None
    };

    Ok(CreatedWorkTeam {
        team_id: team_id.to_string(),
        link_id,
        item_id,
        settings: TeamSettings {
            team_id: team_id.to_string(),
            template,
            default_view,
            default_type_id,
            stages,
            version: 1,
        },
    })
}
