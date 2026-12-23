//! Composite atomic `POST /v1/work-teams` command: creates a canonical People team, its roster,
//! ReBAC tuples, Work workflow settings, optional initial context link, and optional work item
//! team assignment inside one serialized PostgreSQL transaction so any failure rolls everything back.
use std::collections::HashSet;

use achilles_contacts::ContactsError;
use achilles_contacts::appearance::Appearance;
use achilles_contacts::teams::is_valid_handle;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_perm::{
    ObjectRef, ObjectType, PgTupleWriter, Relation, Subject, SubjectType, Tuple, TupleSubject,
};
use achilles_tasks::{
    Result, access, begin, db, denied, invalid, missing, parse_id,
    receipt::Receipt,
    rosters::{
        self, CreateWorkTeamRequest, CreatedWorkTeam, WorkTeamInitialAssignment,
        WorkTeamInitialContext, WorkTeamSettingsInput, WorkTeamSpec,
    },
};
use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::post,
};
use serde_json::json;
use uuid::Uuid;

use super::super::{OrgCaller, OrgState, request_key};

const MAX_NAME_LEN: usize = 120;
const MAX_DESCRIPTION_LEN: usize = 500;
const MAX_MEMBERS: usize = 500;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(create_work_team),
    components(schemas(
        WorkTeamSpec,
        WorkTeamSettingsInput,
        WorkTeamInitialContext,
        WorkTeamInitialAssignment,
        CreateWorkTeamRequest,
        CreatedWorkTeam,
    ))
)]
pub(super) struct CreateTeamDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new().route("/v1/work-teams", post(create_work_team))
}

#[utoipa::path(
    post,
    path = "/v1/work-teams",
    params(("Idempotency-Key" = String, Header)),
    request_body = CreateWorkTeamRequest,
    responses((status = 201, body = CreatedWorkTeam))
)]
async fn create_work_team(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Json(input): Json<CreateWorkTeamRequest>,
) -> Result<(StatusCode, Json<CreatedWorkTeam>)> {
    let key = request_key(&headers)?;
    let mut tx = begin(&s.pool, &c, true).await?;
    let receipt = Receipt::new(&c, "/work-teams", key, &input)?;
    if let Some(saved) = receipt.replay::<CreatedWorkTeam>(&mut tx).await? {
        if c.is_guest() || !c.is_org_admin() {
            return Err(denied());
        }
        let saved_team_id = parse_id(&saved.team_id, "teamId")?;
        let exists: Option<Uuid> =
            sqlx::query_scalar("SELECT id FROM teams WHERE org_id = $1 AND id = $2")
                .bind(c.org_id)
                .bind(saved_team_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(db)?;
        if exists.is_none() {
            return Err(missing());
        }
        if let Some(ref ctx) = input.context {
            let ctx_id = parse_id(&ctx.id, "/context/id")?;
            match ctx.kind.as_str() {
                "project" => access::project(&mut tx, &c, ctx_id, false).await?,
                "product" => access::product(&mut tx, &c, ctx_id, false).await?,
                _ => return Err(invalid("/context/kind")),
            }
        }
        if let Some(ref saved_item) = saved.item_id {
            let item_id = parse_id(saved_item, "itemId")?;
            access::item(&mut tx, &c, item_id, false).await?;
        }
        return Ok((StatusCode::CREATED, Json(saved)));
    }

    // Creating a People team requires org owner or admin authority; context management alone never suffices.
    if c.is_guest() || !c.is_org_admin() {
        return Err(denied());
    }

    if !is_valid_handle(&input.team.handle) {
        return Err(invalid("/team/handle"));
    }
    let name = input.team.name.trim().to_owned();
    if name.is_empty() || name.chars().count() > MAX_NAME_LEN || name.chars().any(char::is_control)
    {
        return Err(invalid("/team/name"));
    }
    let description = input
        .team
        .description
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_owned();
    if description.chars().count() > MAX_DESCRIPTION_LEN
        || description.chars().any(char::is_control)
    {
        return Err(invalid("/team/description"));
    }
    // C08 specifies `autoSpace: false` for composite Work team creation; Space provisioning stays on `/v1/teams`.
    if input.team.auto_space {
        return Err(invalid("/team/autoSpace"));
    }
    let appearance =
        Appearance::parse(input.team.icon.clone(), input.team.color.clone()).map_err(|err| {
            match err {
                ContactsError::Invalid(errors) if errors.iter().all(|e| e.field == "/color") => {
                    invalid("/team/color")
                }
                _ => invalid("/team/icon"),
            }
        })?;
    if input.team.member_ids.len() > MAX_MEMBERS {
        return Err(invalid("/team/memberIds"));
    }

    let lead_id = parse_id(&input.team.lead_id, "/team/leadId")?;
    let lead_ok = achilles_contacts::find_membership(&mut *tx, c.org_id, lead_id)
        .await?
        .is_some_and(|m| m.can_join_team());
    if !lead_ok {
        return Err(invalid("/team/leadId"));
    }

    let mut seen = HashSet::with_capacity(input.team.member_ids.len() + 1);
    let mut roster = Vec::with_capacity(input.team.member_ids.len() + 1);
    seen.insert(lead_id);
    roster.push(lead_id);
    for raw in &input.team.member_ids {
        let uid = parse_id(raw, "/team/memberIds")?;
        let ok = achilles_contacts::find_membership(&mut *tx, c.org_id, uid)
            .await?
            .is_some_and(|m| m.can_join_team());
        if !ok {
            return Err(invalid("/team/memberIds"));
        }
        if seen.insert(uid) {
            roster.push(uid);
        }
    }

    let team_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO teams (id, org_id, handle, name, description, lead_id, auto_space, icon, color)
         VALUES ($1, $2, $3, $4, $5, $6, false, $7, $8)",
    )
    .bind(team_id)
    .bind(c.org_id)
    .bind(&input.team.handle)
    .bind(&name)
    .bind(&description)
    .bind(lead_id)
    .bind(appearance.icon())
    .bind(appearance.color())
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    for &uid in &roster {
        sqlx::query(
            "INSERT INTO team_members (id, org_id, team_id, user_id) VALUES ($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(c.org_id)
        .bind(team_id)
        .bind(uid)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    let org = c.org()?;
    let audit_ctx = c.audit_context()?;
    let obj =
        ObjectRef::new(ObjectType::new("team").map_err(perm_err)?, team_id).map_err(perm_err)?;
    let mut tuples = Vec::with_capacity(roster.len() + 1);
    tuples.push(team_tuple(&obj, "lead", lead_id)?);
    for &uid in &roster {
        tuples.push(team_tuple(&obj, "member", uid)?);
    }
    PgTupleWriter::write(&mut tx, org, &audit_ctx, &tuples)
        .await
        .map_err(perm_write_err)?;

    c.audit(
        &mut tx,
        "team.created",
        "team",
        team_id,
        json!({
            "handle": input.team.handle,
            "leadId": lead_id.to_string(),
            "memberCount": roster.len(),
        }),
    )
    .await?;

    let created = rosters::attach_after_team_create(
        &mut tx,
        &c,
        team_id,
        lead_id,
        input.settings,
        input.context,
        input.assignment,
    )
    .await?;

    receipt.save(&mut tx, &created).await?;
    tx.commit().await.map_err(db)?;
    Ok((StatusCode::CREATED, Json(created)))
}

fn team_tuple(object: &ObjectRef, relation: &str, user_id: Uuid) -> Result<Tuple> {
    Ok(Tuple {
        object: object.clone(),
        relation: Relation::new(relation).map_err(perm_err)?,
        subject: TupleSubject::Subject(Subject::new(SubjectType::User, user_id).map_err(perm_err)?),
    })
}

fn perm_err(err: impl std::fmt::Display) -> ApiError {
    ApiError::new(ErrorCode::Internal).with_cause(err.to_string())
}

fn perm_write_err(err: achilles_perm::PermError) -> ApiError {
    ApiError::new(ErrorCode::Internal).with_cause(err.to_string())
}
