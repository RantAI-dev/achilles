//! Test-only scheduled-jobs endpoint (`POST /internal/test/scheduled-jobs/advance`) and the
//! `contract.ping` job handler, mounted and registered only under `AppEnv::Test`.

use std::sync::Arc;

use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_db::BoxFuture;
use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobRegistry, ScheduledJobHandler, run_due_jobs_for_org,
};
use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, insert_outbox_event};
use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::post;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use tokio::sync::Notify;
use uuid::Uuid;

const ADVANCE_JOBS_PATH: &str = "/internal/test/scheduled-jobs/advance";
const MAX_ADVANCE_SECONDS: i64 = 31_536_000;
const MAX_ORG_JOBS_PER_CALL: u32 = 100;
const MAX_TEST_JOBS_BODY_BYTES: usize = 16 * 1024;

/// Shared state for the test-only scheduled-jobs endpoint.
#[derive(Clone)]
pub struct TestJobsState {
    pool: PgPool,
    registry: Arc<JobRegistry>,
    outbox_wake: Arc<Notify>,
}

impl TestJobsState {
    /// Creates [`TestJobsState`] with the database pool, job registry and shared outbox wake.
    #[must_use]
    pub fn new(pool: PgPool, registry: Arc<JobRegistry>, outbox_wake: Arc<Notify>) -> Self {
        Self {
            pool,
            registry,
            outbox_wake,
        }
    }
}

/// Test-only job handler for `contract.ping`: writes one `targeted` outbox row `contract.pinged`.
pub struct ContractPingJob;

impl ScheduledJobHandler for ContractPingJob {
    fn kind(&self) -> &'static str {
        "contract.ping"
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        _ctx: &'a JobContext,
    ) -> BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move {
            let user_id = job
                .payload
                .get("userId")
                .and_then(Value::as_str)
                .and_then(|raw| Uuid::parse_str(raw).ok())
                .ok_or_else(|| {
                    JobError::Permanent("contract.ping requires payload.userId UUID".to_owned())
                })?;

            insert_outbox_event(
                conn,
                &NewOutboxEvent {
                    id: Uuid::now_v7(),
                    org_id: Some(job.org_id),
                    event_type: "contract.pinged".to_owned(),
                    aggregate_type: "contract".to_owned(),
                    aggregate_id: job.id,
                    delivery_mode: DeliveryMode::Targeted,
                    target: Some((job.org_id, user_id)),
                    payload: json!({
                        "jobId": job.id.hyphenated().to_string(),
                        "orgId": job.org_id.hyphenated().to_string(),
                    }),
                },
            )
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;

            Ok(())
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdvanceJobsBody {
    org_id: Uuid,
    #[serde(default)]
    advance_seconds: Option<i64>,
    #[serde(default)]
    kind: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct ValidatedAdvanceRequest {
    org_id: Uuid,
    advance_seconds: i64,
    kind: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AdvanceJobsResponse {
    processed: u32,
    succeeded: u32,
    failed: u32,
    retried: u32,
}

/// Routes for `/internal/test/scheduled-jobs/*`. Mounted only when `config.env == AppEnv::Test`.
pub(crate) fn router() -> Router<TestJobsState> {
    Router::new()
        .route(ADVANCE_JOBS_PATH, post(advance_scheduled_jobs))
        .layer(DefaultBodyLimit::max(MAX_TEST_JOBS_BODY_BYTES))
}

async fn advance_scheduled_jobs(
    State(state): State<TestJobsState>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<impl IntoResponse, ApiError> {
    let req = parse_and_validate_body(&headers, &bytes)?;

    let result = run_due_jobs_for_org(
        &state.pool,
        &state.registry,
        req.org_id,
        req.kind.as_deref(),
        req.advance_seconds,
        MAX_ORG_JOBS_PER_CALL,
    )
    .await;
    state.outbox_wake.notify_one();

    let report = result.map_err(|err| {
        tracing::error!(error = %err, org_id = %req.org_id, "failed to advance scheduled jobs");
        ApiError::new(ErrorCode::Internal)
    })?;

    Ok((
        StatusCode::OK,
        axum::Json(AdvanceJobsResponse {
            processed: report.processed,
            succeeded: report.succeeded,
            failed: report.failed,
            retried: report.retried,
        }),
    ))
}

fn parse_and_validate_body(
    headers: &HeaderMap,
    bytes: &Bytes,
) -> Result<ValidatedAdvanceRequest, ApiError> {
    if !has_json_content_type(headers) {
        return Err(ApiError::new(ErrorCode::UnsupportedMediaType));
    }
    let body: AdvanceJobsBody = serde_json::from_slice(bytes).map_err(|_| {
        ApiError::new(ErrorCode::InvalidRequest).with_message("The request body is not valid.")
    })?;
    let advance_seconds = body.advance_seconds.unwrap_or(0);
    if !(0..=MAX_ADVANCE_SECONDS).contains(&advance_seconds) {
        return Err(ApiError::new(ErrorCode::InvalidRequest)
            .with_message("advanceSeconds must be an integer between 0 and 31536000."));
    }
    Ok(ValidatedAdvanceRequest {
        org_id: body.org_id,
        advance_seconds,
        kind: body.kind,
    })
}

fn has_json_content_type(headers: &HeaderMap) -> bool {
    let Some(raw) = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let mime = raw.split(';').next().unwrap_or("").trim();
    mime.eq_ignore_ascii_case("application/json")
        || (mime.starts_with("application/") && mime.ends_with("+json"))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    fn json_headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, "application/json".parse().unwrap());
        headers
    }

    #[test]
    fn valid_bodies_parse_with_defaults_and_bounds() {
        let org_id = Uuid::now_v7();
        let headers = json_headers();

        let minimal = Bytes::from(format!(r#"{{"orgId":"{org_id}"}}"#));
        assert_eq!(
            parse_and_validate_body(&headers, &minimal).unwrap(),
            ValidatedAdvanceRequest {
                org_id,
                advance_seconds: 0,
                kind: None,
            }
        );

        let full = Bytes::from(format!(
            r#"{{"orgId":"{org_id}","advanceSeconds":31536000,"kind":"contract.ping"}}"#
        ));
        assert_eq!(
            parse_and_validate_body(&headers, &full).unwrap(),
            ValidatedAdvanceRequest {
                org_id,
                advance_seconds: 31_536_000,
                kind: Some("contract.ping".to_owned()),
            }
        );
    }

    #[test]
    fn invalid_bodies_return_invalid_request() {
        let org_id = Uuid::now_v7();
        let headers = json_headers();
        for raw in [
            "{}".to_owned(),
            r#"{"orgId":"not-a-uuid"}"#.to_owned(),
            format!(r#"{{"orgId":"{org_id}","advanceSeconds":-1}}"#),
            format!(r#"{{"orgId":"{org_id}","advanceSeconds":31536001}}"#),
            format!(r#"{{"orgId":"{org_id}","advanceSeconds":1.5}}"#),
            format!(r#"{{"orgId":"{org_id}","advanceSeconds":"60"}}"#),
            "not json".to_owned(),
        ] {
            let err = parse_and_validate_body(&headers, &Bytes::from(raw.clone())).unwrap_err();
            assert_eq!(err.code(), ErrorCode::InvalidRequest, "for {raw}");
        }
    }
}
