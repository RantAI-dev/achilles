//! Explicit per-project Finance grant administration endpoints.
use crate::org::work::{OrgCaller, OrgState};
use achilles_tasks::{
    Page, PageQuery, Result,
    delivery::controls::{self, ProjectFinanceAccess, UpsertFinanceAccess},
    parse_id,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{StatusCode, Uri},
    routing::{get, put},
};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(list_finance_access, upsert_finance_access, revoke_finance_access),
    components(schemas(
        ProjectFinanceAccess,
        UpsertFinanceAccess,
        Page<ProjectFinanceAccess>,
    ))
)]
pub(super) struct FinanceDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            "/v1/projects/{projectId}/finance-access",
            get(list_finance_access),
        )
        .route(
            "/v1/projects/{projectId}/finance-access/{userId}",
            put(upsert_finance_access).delete(revoke_finance_access),
        )
}

#[utoipa::path(get, path = "/v1/projects/{projectId}/finance-access", params(("projectId" = String, Path), PageQuery), responses((status = 200, body = Page<ProjectFinanceAccess>)))]
async fn list_finance_access(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path(project_id): Path<String>,
    uri: Uri,
) -> Result<Json<Page<ProjectFinanceAccess>>> {
    Ok(Json(
        controls::list_finance_access(
            &s.pool,
            &c,
            parse_id(&project_id, "projectId")?,
            super::super::pagination(&uri)?,
        )
        .await?,
    ))
}

#[utoipa::path(put, path = "/v1/projects/{projectId}/finance-access/{userId}", params(("projectId" = String, Path), ("userId" = String, Path)), request_body = UpsertFinanceAccess, responses((status = 200, body = ProjectFinanceAccess)))]
async fn upsert_finance_access(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((project_id, user_id)): Path<(String, String)>,
    Json(input): Json<UpsertFinanceAccess>,
) -> Result<Json<ProjectFinanceAccess>> {
    Ok(Json(
        controls::upsert_finance_access(
            &s.pool,
            &c,
            parse_id(&project_id, "projectId")?,
            parse_id(&user_id, "userId")?,
            input,
        )
        .await?,
    ))
}

#[utoipa::path(delete, path = "/v1/projects/{projectId}/finance-access/{userId}", params(("projectId" = String, Path), ("userId" = String, Path)), responses((status = 204)))]
async fn revoke_finance_access(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    Path((project_id, user_id)): Path<(String, String)>,
) -> Result<StatusCode> {
    controls::revoke_finance_access(
        &s.pool,
        &c,
        parse_id(&project_id, "projectId")?,
        parse_id(&user_id, "userId")?,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}
