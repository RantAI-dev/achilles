//! HTTP handler for atomic work captures from a source resource.
use super::required_request_key;
use super::source_access::SourceResolver;
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};
use achilles_tasks::{
    Result, missing,
    resources::{
        ResourceRef,
        captures::{CaptureDraft, CaptureInput, CaptureResult, capture},
    },
};
use axum::{Json, Router, extract::State, http::HeaderMap, routing::post};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(create_capture),
    components(schemas(CaptureInput, CaptureDraft, CaptureResult, ResourceRef))
)]
pub(super) struct CapturesDoc;

pub(super) fn router() -> Router<OrgState> {
    Router::new().route("/v1/work-captures", post(create_capture))
}

#[utoipa::path(
    post,
    path = "/v1/work-captures",
    params(("Idempotency-Key" = String, Header, description = "Command idempotency key")),
    request_body = CaptureInput,
    responses(
        (status = 201, description = "Work item captured", body = CaptureResult),
        (status = 200, description = "Action already captured; existing target returned", body = CaptureResult),
        (status = 400, description = "Invalid capture payload", body = ErrorEnvelope),
        (status = 403, description = "Destination or assignment not permitted", body = ErrorEnvelope),
        (status = 404, description = "Source, project, or related object not found/readable", body = ErrorEnvelope),
        (status = 409, description = "Stale or conflicting destination state", body = ErrorEnvelope),
    )
)]
pub(super) async fn create_capture(
    State(s): State<OrgState>,
    OrgCaller(c): OrgCaller,
    headers: HeaderMap,
    Json(mut input): Json<CaptureInput>,
) -> Result<(axum::http::StatusCode, Json<CaptureResult>)> {
    input.source = input.source.validate("/source")?;
    let _ = SourceResolver::new(&s, &c)
        .resolve(&input.source)
        .await
        .ok_or_else(missing)?;
    let key = required_request_key(&headers)?;
    let outcome = capture(s.pool(), &c, key, input).await?;
    if outcome.created
        && let Some(wake) = s.outbox_wake()
    {
        wake.notify_one();
    }
    let status = if outcome.created {
        axum::http::StatusCode::CREATED
    } else {
        axum::http::StatusCode::OK
    };
    Ok((status, Json(outcome.result)))
}
