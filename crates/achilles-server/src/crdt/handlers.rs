//! HTTP handlers for the document routes: the scoped ticket, the whole-state read and
//! the document socket upgrade. The ticket and state routes share one access check that
//! answers the same 404 for no view access, a missing or foreign asset, a trashed asset
//! and a kind with no handler, so none of them can be told apart from outside.

use std::sync::Arc;

use achilles_auth::SessionContext;
use achilles_collab::run_document_socket;
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use achilles_crdt::{CrdtError, DocState};
use achilles_realtime::ticket::TicketScope;
use achilles_workspace::WorkspaceCaller;
use achilles_workspace::assets::DocumentAccessInfo;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::{Extension, Path, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tracing::Instrument;
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{ReadTxn, StateVector, Transact, Update};

use crate::auth::Session;
use crate::crdt::CrdtState;
use crate::crdt::transport::AxumDocTransport;
use crate::middleware::ErrorEnvelope;
use crate::web_guard::Client;
use crate::ws::handlers::{
    AdmittedUpgrade, WsTicketResponse, admit_upgrade, issue_ticket_response, ticket_origin,
};

/// The generation of the state a `GET .../state` answer carries.
const GENERATION_HEADER: HeaderName = HeaderName::from_static("achilles-crdt-generation");
/// Seconds to ask callers to wait when no state merge slot is free.
const RETRY_AFTER_SECONDS: u64 = 5;
/// Headroom above the frame cap for axum's own limits, so a frame one byte over the cap
/// reaches the socket loop, which closes it 1009 itself.
const AXUM_HEADROOM_BYTES: usize = 1024 * 1024;

/// Parses one asset path id the way the workspace routes do: a field error, never a bare
/// framework rejection.
fn parse_asset_id(raw: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw).map_err(|_| {
        ApiError::invalid(vec![FieldError {
            field: "/assetId".to_owned(),
            code: "invalid".to_owned(),
            message: "Use a valid UUID.".to_owned(),
        }])
    })
}

/// The one access check of the ticket and state routes: the caller's document access, or
/// the shared 404 when there is none or the kind has no handler.
async fn require_document_access(
    state: &CrdtState,
    session: &SessionContext,
    asset_id: Uuid,
) -> Result<DocumentAccessInfo, ApiError> {
    let caller = WorkspaceCaller::from_session(session, None);
    match state.workspace.document_access(&caller, asset_id).await {
        Ok(Some(info)) if state.handler_kinds.contains(&info.kind) => Ok(info),
        Ok(_) => Err(ApiError::new(ErrorCode::NotFound)),
        Err(err) => Err(ApiError::from(err)),
    }
}

/// Issues a single-use ticket scoped to one document, bound to the caller's session and
/// `Origin`, after the 404 rule above.
#[utoipa::path(
    post,
    path = "/v1/crdt/{assetId}/ws-ticket",
    params(("assetId" = String, Path, description = "Asset ID (UUID)")),
    responses(
        (
            status = 201,
            description = "One-time document WebSocket authentication ticket",
            body = WsTicketResponse,
            headers(("Cache-Control" = String, description = "no-store"))
        ),
        (status = 400, description = "Path assetId is not a valid UUID", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin is not allowed", body = ErrorEnvelope),
        (
            status = 404,
            description = "No view access, or the asset is missing, foreign, trashed, or of a kind with no handler",
            body = ErrorEnvelope
        ),
        (
            status = 503,
            description = "WebSocket ticket store is full",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn issue_document_ticket(
    State(state): State<CrdtState>,
    session: Session,
    Path(raw_asset_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let origin = match ticket_origin(&headers) {
        Ok(origin) => origin,
        Err(response) => return response,
    };
    let asset_id = match parse_asset_id(&raw_asset_id) {
        Ok(asset_id) => asset_id,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = require_document_access(&state, &session.ctx, asset_id).await {
        return err.into_response();
    }
    issue_ticket_response(
        &state.tickets,
        session.ctx,
        &origin,
        TicketScope::Document { asset_id },
    )
}

/// Merges one stored state into a single Yjs v1 update: the snapshot first, then every
/// update after it in seq order. Runs on a blocking thread; three stored-byte failures
/// are the one unusable shape.
fn merge_doc_state(loaded: &DocState) -> Result<Vec<u8>, ()> {
    let doc = achilles_crdt::new_document();
    {
        let mut txn = doc.transact_mut();
        if let Some(snapshot) = loaded.snapshot.as_deref() {
            apply(&mut txn, snapshot)?;
        }
        for stored in &loaded.updates {
            apply(&mut txn, &stored.payload)?;
        }
    }
    Ok(doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default()))
}

fn apply(txn: &mut yrs::TransactionMut<'_>, bytes: &[u8]) -> Result<(), ()> {
    let update = Update::decode_v1(bytes).map_err(|_| ())?;
    txn.apply_update(update).map_err(|_| ())
}

/// Takes one merge slot without queueing: with none free the caller answers the
/// documented 503 at once, before any state is loaded.
fn try_merge_permit(permits: &Arc<Semaphore>) -> Result<OwnedSemaphorePermit, ApiError> {
    Arc::clone(permits)
        .try_acquire_owned()
        .map_err(|_| ApiError::new(ErrorCode::Unavailable).with_retry_after(RETRY_AFTER_SECONDS))
}

/// Reads the whole committed state of one document as one Yjs v1 update, under the same
/// 404 rule as the ticket route. PostgreSQL is the source: a room's live document is
/// never read here.
#[utoipa::path(
    get,
    path = "/v1/crdt/{assetId}/state",
    params(("assetId" = String, Path, description = "Asset ID (UUID)")),
    responses(
        (
            status = 200,
            description = "The whole document state as one Yjs v1 update",
            content_type = "application/octet-stream",
            headers(
                ("Achilles-Crdt-Generation" = i64, description = "The generation the state was read at"),
                ("Cache-Control" = String, description = "no-store")
            )
        ),
        (status = 400, description = "Path assetId is not a valid UUID", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (
            status = 404,
            description = "No view access, or the asset is missing, foreign, trashed, or of a kind with no handler",
            body = ErrorEnvelope
        ),
        (
            status = 503,
            description = "Too many state merges at once",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn document_state(
    State(state): State<CrdtState>,
    session: Session,
    Path(raw_asset_id): Path<String>,
) -> Response {
    let asset_id = match parse_asset_id(&raw_asset_id) {
        Ok(asset_id) => asset_id,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = require_document_access(&state, &session.ctx, asset_id).await {
        return err.into_response();
    }
    let permit = match try_merge_permit(&state.merge_permits) {
        Ok(permit) => permit,
        Err(err) => return err.into_response(),
    };
    let loaded = match state.store.load_state(session.ctx.org_id, asset_id).await {
        Ok(loaded) => loaded,
        Err(CrdtError::AssetNotFound) => {
            return ApiError::new(ErrorCode::NotFound).into_response();
        }
        Err(err) => {
            return ApiError::new(ErrorCode::Internal)
                .with_cause(err)
                .into_response();
        }
    };
    let generation = loaded.generation;
    // The permit rides inside the blocking closure, so a dropped request keeps its
    // slot until the merge actually ends.
    let merged = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        merge_doc_state(&loaded)
    })
    .await;
    match merged {
        Ok(Ok(bytes)) => {
            let generation_header = HeaderValue::try_from(generation.to_string())
                .unwrap_or_else(|_| HeaderValue::from_static("0"));
            (
                StatusCode::OK,
                [
                    (
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/octet-stream"),
                    ),
                    (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
                    (GENERATION_HEADER.clone(), generation_header),
                ],
                bytes,
            )
                .into_response()
        }
        Ok(Err(())) => ApiError::new(ErrorCode::Internal)
            .with_cause("stored document state does not merge")
            .into_response(),
        Err(err) => ApiError::new(ErrorCode::Internal)
            .with_cause(err)
            .into_response(),
    }
}

// Not described in OpenAPI, like `GET /v1/ws`: utoipa cannot describe the upgrade.
pub(crate) async fn document_socket(
    State(state): State<CrdtState>,
    Client(client): Client,
    Path(raw_asset_id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
    request_id: Option<Extension<RequestId>>,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let admitted = match admit_upgrade(
        &state.gateway,
        &state.allowed_origins,
        client.ip,
        &uri,
        &headers,
        upgrade,
    ) {
        Ok(admitted) => admitted,
        Err(response) => return response,
    };
    let AdmittedUpgrade {
        origin,
        admission,
        upgrade,
    } = admitted;
    let asset_id = match parse_asset_id(&raw_asset_id) {
        Ok(asset_id) => asset_id,
        Err(err) => return err.into_response(),
    };

    let req_id = request_id.map_or_else(
        || RequestId::from_header(None).as_str().to_owned(),
        |Extension(id)| id.as_str().to_owned(),
    );
    let manager = Arc::clone(&state.manager);
    let registry = Arc::clone(state.gateway.registry());
    let tickets = Arc::clone(&state.tickets);
    let axum_cap = state.max_frame_bytes.saturating_add(AXUM_HEADROOM_BYTES);

    upgrade
        .max_message_size(axum_cap)
        .max_frame_size(axum_cap)
        .on_upgrade(move |socket| {
            let span = tracing::info_span!("crdt_ws", request_id = %req_id);
            run_document_socket(
                manager,
                AxumDocTransport::new(socket),
                registry,
                admission,
                tickets,
                asset_id,
                origin,
            )
            .instrument(span)
        })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn try_merge_permit_answers_503_when_every_slot_is_held() {
        let permits = Arc::new(Semaphore::new(1));
        let held = Arc::clone(&permits).try_acquire_owned().unwrap();

        let err = try_merge_permit(&permits).unwrap_err();
        assert_eq!(err.code(), ErrorCode::Unavailable);
        assert_eq!(err.status(), 503, "the documented state-route 503");
        let response = err.into_response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            response
                .headers()
                .get(header::RETRY_AFTER)
                .map(|value| value.to_str().unwrap_or_default()),
            Some(RETRY_AFTER_SECONDS.to_string().as_str()),
            "the 503 carries Retry-After"
        );

        drop(held);
        assert!(
            try_merge_permit(&permits).is_ok(),
            "a free slot is taken without queueing"
        );
    }
}
