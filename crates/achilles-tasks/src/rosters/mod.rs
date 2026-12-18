//! Work v7 team rosters, local participants, direct contributors, settings, and pins.
//!
//! People (`teams`, `team_members`) is the sole canonical directory. Participation links and
//! direct contributors never alter People memberships, `owner_team_id`, or context ACLs.
pub mod contributors;
pub mod links;
pub mod queries;
pub mod types;

use std::collections::{HashMap, HashSet};

use achilles_core::error_codes::ErrorCode;
use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, OutboxError, insert_outbox_event};
use sqlx::{AssertSqlSafe, PgConnection};
use uuid::Uuid;

use crate::{ApiError, Caller, Result, access, db, denied, invalid, missing, parse_id};

pub use contributors::{
    add_contributor, list_contributors, remove_contributor, update_contributor,
};
pub use links::{link_team, link_team_in_tx, list_team_links, unlink_team, update_team_link};
pub use queries::{
    attach_after_team_create, get_settings, list_person_roles, list_team_contexts, list_work_teams,
    pin_team, unpin_team, update_settings,
};
pub use types::*;

/// Identifies whether a roster operation targets a project or a product.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContextKind {
    Project,
    Product,
}

impl ContextKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Project => "project",
            Self::Product => "product",
        }
    }

    #[must_use]
    pub(crate) const fn column(self) -> &'static str {
        match self {
            Self::Project => "project_id",
            Self::Product => "product_id",
        }
    }

    #[must_use]
    pub(crate) const fn route_prefix(self) -> &'static str {
        match self {
            Self::Project => "/projects",
            Self::Product => "/products",
        }
    }
}

pub(crate) const MAX_RESPONSIBILITY_LEN: usize = 96;
pub(crate) const MAX_ROLE_LABEL_LEN: usize = 60;
pub(crate) const MAX_PARTICIPANTS: usize = 500;

/// Checks context access FIRST (returning 404 when hidden or cross-org), then blocks guests
/// from People-backed roster operations without leaking hidden context existence.
pub(crate) async fn check_context_access(
    conn: &mut PgConnection,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    manage: bool,
) -> Result<()> {
    match kind {
        ContextKind::Project => access::project(conn, caller, context_id, manage).await?,
        ContextKind::Product => access::product(conn, caller, context_id, manage).await?,
    }
    if caller.is_guest() {
        return Err(denied());
    }
    Ok(())
}

/// Evaluates whether the caller can currently manage participation on a visible context.
pub(crate) async fn can_manage_context(
    conn: &mut PgConnection,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
) -> Result<bool> {
    if caller.is_guest() {
        return Ok(false);
    }
    let managed = match kind {
        ContextKind::Project => {
            let sql = format!(
                "SELECT p.state = 'active' AND (p.lead_id = $2 OR $3 OR (p.visibility <> 'private' AND EXISTS(
                    SELECT 1 FROM teams WHERE org_id = $1 AND id = p.owner_team_id AND lead_id = $2
                 )))
                 FROM task_projects p WHERE p.org_id = $1 AND p.id = $5 AND {}",
                access::PROJECT_READ
            );
            sqlx::query_scalar::<_, bool>(AssertSqlSafe(sql.as_str()))
                .bind(caller.org_id)
                .bind(caller.user_id)
                .bind(caller.is_org_admin())
                .bind(caller.is_guest())
                .bind(context_id)
                .fetch_optional(conn)
                .await
                .map_err(db)?
        }
        ContextKind::Product => {
            let sql = format!(
                "SELECT (NOT p.is_archived) AND (p.owner_id = $2 OR $3)
                 FROM products p WHERE p.org_id = $1 AND p.id = $5 AND {}",
                access::PRODUCT_READ
            );
            sqlx::query_scalar::<_, bool>(AssertSqlSafe(sql.as_str()))
                .bind(caller.org_id)
                .bind(caller.user_id)
                .bind(caller.is_org_admin())
                .bind(caller.is_guest())
                .bind(context_id)
                .fetch_optional(conn)
                .await
                .map_err(db)?
        }
    };
    Ok(managed.unwrap_or(false))
}

/// Verifies a People team exists in `caller.org_id` and returns its `lead_id`.
pub(crate) async fn lock_team_lead(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
) -> Result<Uuid> {
    sqlx::query_scalar::<_, Uuid>(
        "SELECT lead_id FROM teams WHERE org_id = $1 AND id = $2 FOR KEY SHARE",
    )
    .bind(org_id)
    .bind(team_id)
    .fetch_optional(conn)
    .await
    .map_err(db)?
    .ok_or_else(missing)
}

/// Validates a non-empty, bounded, control-char-free text field.
pub(crate) fn validate_text(raw: &str, max_len: usize, field: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > max_len
        || trimmed.chars().any(char::is_control)
    {
        return Err(invalid(field));
    }
    Ok(trimmed.to_owned())
}

/// Validates and normalizes `expectedVersion` (>= 1).
pub(crate) fn validate_expected_version(version: Option<i64>, field: &str) -> Result<i64> {
    match version {
        Some(v) if v >= 1 => Ok(v),
        _ => Err(invalid(field)),
    }
}

/// Validates contact + participants structure (pure validation before DB membership check).
/// Returns participants sorted by `user_id` for deterministic locking and storage.
pub(crate) fn validate_participants(
    raw_contact_id: &str,
    raw_participants: &[TeamParticipantInput],
) -> Result<(Uuid, Vec<(Uuid, String)>)> {
    let contact_id = parse_id(raw_contact_id, "/contactId")?;
    if raw_participants.is_empty() || raw_participants.len() > MAX_PARTICIPANTS {
        return Err(invalid("/participants"));
    }
    let mut seen = HashSet::with_capacity(raw_participants.len());
    let mut out = Vec::with_capacity(raw_participants.len());
    for entry in raw_participants {
        let user_id = parse_id(&entry.user_id, "/participants")?;
        if !seen.insert(user_id) {
            return Err(invalid("/participants"));
        }
        let role_label = validate_text(&entry.role_label, MAX_ROLE_LABEL_LEN, "/participants")?;
        out.push((user_id, role_label));
    }
    if !seen.contains(&contact_id) {
        return Err(invalid("/contactId"));
    }
    out.sort_by_key(|(uid, _)| *uid);
    Ok((contact_id, out))
}

/// Verifies every participant is currently an active non-guest member of `team_id` in `org_id`.
pub(crate) async fn verify_active_team_members(
    conn: &mut PgConnection,
    org_id: Uuid,
    team_id: Uuid,
    participants: &[(Uuid, String)],
) -> Result<()> {
    let user_ids: Vec<Uuid> = participants.iter().map(|(uid, _)| *uid).collect();
    let eligible: Vec<Uuid> = sqlx::query_scalar(
        "SELECT tm.user_id
         FROM team_members tm
         JOIN org_members om ON om.org_id = tm.org_id AND om.user_id = tm.user_id
         JOIN users u ON u.id = om.user_id
         WHERE tm.org_id = $1
           AND tm.team_id = $2
           AND tm.user_id = ANY($3)
           AND om.deactivated_at IS NULL
           AND om.role <> 'guest'
           AND u.status = 'active'",
    )
    .bind(org_id)
    .bind(team_id)
    .bind(&user_ids)
    .fetch_all(conn)
    .await
    .map_err(db)?;

    if eligible.len() != user_ids.len() {
        return Err(invalid("/participants"));
    }
    Ok(())
}

/// Verifies a user is an active internal (non-guest) member of `org_id`.
pub(crate) async fn verify_active_internal_member(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    field: &str,
) -> Result<()> {
    let ok = achilles_contacts::find_membership(conn, org_id, user_id)
        .await?
        .is_some_and(|m| m.can_manage_people());
    if !ok {
        return Err(invalid(field));
    }
    Ok(())
}

/// Default workflow preset for a template name (T01c).
#[must_use]
pub fn preset_for_template(
    template: &str,
) -> Option<(&'static str, &'static str, &'static str, TeamStageLabels)> {
    match template.trim().to_ascii_lowercase().as_str() {
        "custom" => Some((
            "Custom",
            "Board",
            "task",
            TeamStageLabels {
                todo: "To do".into(),
                in_progress: "In progress".into(),
                in_review: "In review".into(),
                done: "Done".into(),
            },
        )),
        "engineering" => Some((
            "Engineering",
            "Board",
            "story",
            TeamStageLabels {
                todo: "Backlog".into(),
                in_progress: "Development".into(),
                in_review: "QA".into(),
                done: "Released".into(),
            },
        )),
        "marketing" => Some((
            "Marketing",
            "Calendar",
            "content",
            TeamStageLabels {
                todo: "Draft".into(),
                in_progress: "In review".into(),
                in_review: "Scheduled".into(),
                done: "Published".into(),
            },
        )),
        "business" => Some((
            "Business",
            "List",
            "proposal",
            TeamStageLabels {
                todo: "Draft".into(),
                in_progress: "Internal review".into(),
                in_review: "Sent".into(),
                done: "Accepted".into(),
            },
        )),
        "operations" => Some((
            "Operations",
            "List",
            "task",
            TeamStageLabels {
                todo: "Received".into(),
                in_progress: "In progress".into(),
                in_review: "Verification".into(),
                done: "Done".into(),
            },
        )),
        _ => None,
    }
}

/// Default settings returned for any team without a saved `work_team_settings` row.
#[must_use]
pub fn default_team_settings(team_id: Uuid) -> TeamSettings {
    TeamSettings {
        team_id: team_id.to_string(),
        template: "Custom".into(),
        default_view: "Board".into(),
        default_type_id: "task".into(),
        stages: TeamStageLabels {
            todo: "To do".into(),
            in_progress: "In progress".into(),
            in_review: "In review".into(),
            done: "Done".into(),
        },
        version: 1,
    }
}

/// Validates and normalizes workflow settings against T01c presets.
pub fn validate_settings_input(
    template: &str,
    default_view: &str,
    default_type_id: Option<&str>,
    stages: Option<TeamStageLabels>,
    prefix: &str,
) -> Result<(String, String, String, TeamStageLabels)> {
    let Some((canon_template, _, preset_type, preset_stages)) = preset_for_template(template)
    else {
        return Err(invalid(&format!("{prefix}/template")));
    };
    let canon_view = match default_view.trim().to_ascii_lowercase().as_str() {
        "board" => "Board",
        "list" => "List",
        "calendar" => "Calendar",
        "timeline" => "Timeline",
        _ => return Err(invalid(&format!("{prefix}/defaultView"))),
    };
    let type_id = match default_type_id {
        Some(raw) => validate_text(raw, 60, &format!("{prefix}/defaultTypeId"))?,
        None => preset_type.to_owned(),
    };
    let stages = match stages {
        Some(s) => TeamStageLabels {
            todo: validate_text(&s.todo, 60, &format!("{prefix}/stages/todo"))?,
            in_progress: validate_text(&s.in_progress, 60, &format!("{prefix}/stages/inProgress"))?,
            in_review: validate_text(&s.in_review, 60, &format!("{prefix}/stages/inReview"))?,
            done: validate_text(&s.done, 60, &format!("{prefix}/stages/done"))?,
        },
        None => preset_stages,
    };
    Ok((canon_template.into(), canon_view.into(), type_id, stages))
}

/// SQL fragment matching tasks attributed to a product (direct, project all, or project selected).
/// Expects outer alias `w` for `tasks`, `$1` = `org_id`, and `product_param` = SQL parameter for `product_id`.
#[must_use]
pub(crate) fn product_item_match_sql(product_param: &str) -> String {
    format!(
        "(EXISTS(SELECT 1 FROM work_products wp WHERE wp.org_id=$1 AND wp.product_id={product_param} AND wp.item_id=w.id)
          OR EXISTS(SELECT 1 FROM work_features wf JOIN features f ON f.org_id=wf.org_id AND f.id=wf.feature_id
                    WHERE wf.org_id=$1 AND wf.item_id=w.id AND f.product_id={product_param})
          OR EXISTS(SELECT 1 FROM project_products pp WHERE pp.org_id=$1 AND pp.product_id={product_param} AND pp.project_id=w.project_id AND pp.mode='all')
          OR EXISTS(SELECT 1 FROM project_product_items ppi WHERE ppi.org_id=$1 AND ppi.product_id={product_param} AND ppi.project_id=w.project_id AND ppi.item_id=w.id))"
    )
}

/// Computes visible open item counts per team for a batch of `team_ids` within an optional context.
/// Follows T01a: distinct visible items, excluding Done, Declined, Triage, Epic, and archived projects.
pub(crate) async fn batch_open_counts(
    conn: &mut PgConnection,
    caller: &Caller,
    team_ids: &[Uuid],
    context: Option<(ContextKind, Uuid)>,
) -> Result<HashMap<Uuid, i64>> {
    if team_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let read_sql = access::item_read();
    let rows: Vec<(Uuid, i64)> = match context {
        Some((ContextKind::Project, project_id)) => {
            let sql = format!(
                "SELECT w.team_id, COUNT(DISTINCT w.id)::bigint
                 FROM tasks w
                 JOIN task_projects tp ON tp.org_id = w.org_id AND tp.id = w.project_id
                 WHERE w.org_id = $1
                   AND w.project_id = $5
                   AND w.team_id = ANY($6)
                   AND tp.state <> 'archived'
                   AND NOT w.is_archived AND w.type_key <> 'epic'
                   AND w.category NOT IN ('done', 'declined', 'triage')
                   AND {read_sql}
                 GROUP BY w.team_id"
            );
            sqlx::query_as(AssertSqlSafe(sql.as_str()))
                .bind(caller.org_id)
                .bind(caller.user_id)
                .bind(caller.is_org_admin())
                .bind(caller.is_guest())
                .bind(project_id)
                .bind(team_ids)
                .fetch_all(conn)
                .await
                .map_err(db)?
        }
        Some((ContextKind::Product, product_id)) => {
            let match_sql = product_item_match_sql("$5");
            let sql = format!(
                "SELECT w.team_id, COUNT(DISTINCT w.id)::bigint
                 FROM tasks w
                 LEFT JOIN task_projects tp ON tp.org_id = w.org_id AND tp.id = w.project_id
                 WHERE w.org_id = $1
                   AND w.team_id = ANY($6)
                   AND COALESCE(tp.state, 'active') <> 'archived'
                   AND NOT w.is_archived AND w.type_key <> 'epic'
                   AND w.category NOT IN ('done', 'declined', 'triage')
                   AND {match_sql}
                   AND {read_sql}
                 GROUP BY w.team_id"
            );
            sqlx::query_as(AssertSqlSafe(sql.as_str()))
                .bind(caller.org_id)
                .bind(caller.user_id)
                .bind(caller.is_org_admin())
                .bind(caller.is_guest())
                .bind(product_id)
                .bind(team_ids)
                .fetch_all(conn)
                .await
                .map_err(db)?
        }
        None => {
            let sql = format!(
                "SELECT w.team_id, COUNT(DISTINCT w.id)::bigint
                 FROM tasks w
                 LEFT JOIN task_projects tp ON tp.org_id = w.org_id AND tp.id = w.project_id
                 WHERE w.org_id = $1
                   AND w.team_id = ANY($5)
                   AND COALESCE(tp.state, 'active') <> 'archived'
                   AND NOT w.is_archived AND w.type_key <> 'epic'
                   AND w.category NOT IN ('done', 'declined', 'triage')
                   AND {read_sql}
                 GROUP BY w.team_id"
            );
            sqlx::query_as(AssertSqlSafe(sql.as_str()))
                .bind(caller.org_id)
                .bind(caller.user_id)
                .bind(caller.is_org_admin())
                .bind(caller.is_guest())
                .bind(team_ids)
                .fetch_all(conn)
                .await
                .map_err(db)?
        }
    };
    Ok(rows.into_iter().collect())
}

/// Emits a `ConsumerOnly` transactional outbox event inside the active write transaction.
pub(crate) async fn emit_roster_outbox(
    conn: &mut PgConnection,
    org_id: Uuid,
    event_type: &str,
    aggregate_type: &str,
    aggregate_id: Uuid,
    payload: serde_json::Value,
) -> Result<()> {
    let event = NewOutboxEvent {
        id: Uuid::now_v7(),
        org_id: Some(org_id),
        event_type: event_type.to_owned(),
        aggregate_type: aggregate_type.to_owned(),
        aggregate_id,
        delivery_mode: DeliveryMode::ConsumerOnly,
        target: None,
        payload,
    };
    insert_outbox_event(conn, &event)
        .await
        .map_err(|err| match err {
            OutboxError::Db(sql_err) => db(sql_err),
            other => ApiError::new(ErrorCode::Internal).with_cause(other.to_string()),
        })
}

/// Escapes `%`, `_`, and `\` for `ILIKE ... ESCAPE '\'`.
pub(crate) fn escape_ilike(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Encodes an opaque keyset cursor for `(name, id)` ordering.
#[must_use]
pub(crate) fn encode_name_cursor(name: &str, id: &str) -> String {
    let payload = format!("{id}\n{name}");
    hex::encode(payload.as_bytes())
}

/// Decodes an opaque keyset cursor for `(name, id)` ordering.
pub(crate) fn decode_name_cursor(raw: &str) -> Result<(String, Uuid)> {
    let bytes = hex::decode(raw).map_err(|_| invalid("cursor"))?;
    let text = String::from_utf8(bytes).map_err(|_| invalid("cursor"))?;
    let Some((id_str, name)) = text.split_once('\n') else {
        return Err(invalid("cursor"));
    };
    let id = Uuid::parse_str(id_str).map_err(|_| invalid("cursor"))?;
    Ok((name.to_owned(), id))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "unit tests")]
mod tests {
    use super::*;

    #[test]
    fn validate_participants_enforces_contact_uniqueness_and_role_bounds() {
        let u1 = Uuid::now_v7();
        let u2 = Uuid::now_v7();
        let ok = validate_participants(
            &u1.to_string(),
            &[
                TeamParticipantInput {
                    user_id: u2.to_string(),
                    role_label: "  Reviewer  ".into(),
                },
                TeamParticipantInput {
                    user_id: u1.to_string(),
                    role_label: "Lead".into(),
                },
            ],
        )
        .unwrap();
        assert_eq!(ok.0, u1);
        assert_eq!(ok.1.len(), 2);

        // Contact not in participants -> 400
        let outsider = Uuid::now_v7();
        assert!(
            validate_participants(
                &outsider.to_string(),
                &[TeamParticipantInput {
                    user_id: u1.to_string(),
                    role_label: "Lead".into(),
                }],
            )
            .is_err()
        );

        // Duplicate participant -> 400
        assert!(
            validate_participants(
                &u1.to_string(),
                &[
                    TeamParticipantInput {
                        user_id: u1.to_string(),
                        role_label: "Lead".into(),
                    },
                    TeamParticipantInput {
                        user_id: u1.to_string(),
                        role_label: "Other".into(),
                    },
                ],
            )
            .is_err()
        );

        // Empty participants -> 400
        assert!(validate_participants(&u1.to_string(), &[]).is_err());

        // Blank role -> 400
        assert!(
            validate_participants(
                &u1.to_string(),
                &[TeamParticipantInput {
                    user_id: u1.to_string(),
                    role_label: "   ".into(),
                }],
            )
            .is_err()
        );
    }

    #[test]
    fn name_cursor_round_trips_and_rejects_garbage() {
        let id = Uuid::now_v7();
        let encoded = encode_name_cursor("Launch Squad", &id.to_string());
        let (name, decoded_id) = decode_name_cursor(&encoded).unwrap();
        assert_eq!(name, "Launch Squad");
        assert_eq!(decoded_id, id);
        assert!(decode_name_cursor("not-hex!").is_err());
        assert!(decode_name_cursor(&hex::encode(b"missing-newline")).is_err());
    }

    #[test]
    fn settings_presets_validate_and_normalize() {
        let (tpl, view, kind, stages) =
            validate_settings_input("marketing", "calendar", None, None, "").unwrap();
        assert_eq!(tpl, "Marketing");
        assert_eq!(view, "Calendar");
        assert_eq!(kind, "content");
        assert_eq!(stages.done, "Published");
        assert!(validate_settings_input("unknown", "Board", None, None, "").is_err());
        assert!(validate_settings_input("Custom", "Gantt", None, None, "").is_err());
    }
}
