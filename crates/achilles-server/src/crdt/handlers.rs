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
use yrs::{Doc, ReadTxn, StateVector, Transact, Update};

use crate::auth::Session;
use crate::crdt::CrdtState;
use crate::crdt::transport::AxumDocTransport;
use crate::middleware::ErrorEnvelope;
use crate::web_guard::Client;
use crate::workspace::parse_uuid;
use crate::ws::handlers::{
    AdmittedUpgrade, WsTicketResponse, admit_upgrade, issue_ticket_response, ticket_origin,
};

/// The generation of the state a `GET .../state` answer carries.
const GENERATION_HEADER: HeaderName = HeaderName::from_static("achilles-crdt-generation");
/// Seconds to ask callers to wait when no slot for a whole state is free.
pub(super) const RETRY_AFTER_SECONDS: u64 = 5;
/// Headroom above the frame cap for axum's own limits, so a frame one byte over the cap
/// reaches the socket loop, which closes it 1009 itself.
const AXUM_HEADROOM_BYTES: usize = 1024 * 1024;

/// Parses one asset path id the way the workspace routes do: a field error, never a bare
/// framework rejection.
pub(crate) fn parse_asset_id(raw: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw).map_err(|_| {
        ApiError::invalid(vec![FieldError {
            field: "/assetId".to_owned(),
            code: "invalid".to_owned(),
            message: "Use a valid UUID.".to_owned(),
        }])
    })
}

/// Parses both ids of a version path. Both are judged, so one answer names every bad one.
pub(super) fn parse_version_ids(
    raw_asset_id: &str,
    raw_version_id: &str,
) -> Result<(Uuid, Uuid), ApiError> {
    let asset_id = parse_asset_id(raw_asset_id);
    let version_id = parse_uuid("/versionId", raw_version_id);
    match (asset_id, version_id) {
        (Ok(asset_id), Ok(version_id)) => Ok((asset_id, version_id)),
        (asset_id, version_id) => {
            let errors = [asset_id.err(), version_id.err()].into_iter().flatten();
            Err(ApiError::invalid(
                errors.flat_map(|err| err.field_errors().to_vec()).collect(),
            ))
        }
    }
}

/// The one access check of the ticket and state routes: the caller's document access, or
/// the shared 404 when there is none or the kind has no handler.
pub(crate) async fn require_document_access(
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

/// Merges one stored state into one document: the snapshot first, then every update after it
/// in seq order. Runs on a blocking thread; three stored-byte failures are the one unusable
/// shape.
fn merge_doc_state(loaded: &DocState) -> Result<Doc, ()> {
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
    Ok(doc)
}

fn apply(txn: &mut yrs::TransactionMut<'_>, bytes: &[u8]) -> Result<(), ()> {
    let update = Update::decode_v1(bytes).map_err(|_| ())?;
    txn.apply_update(update).map_err(|_| ())
}

/// Runs one merge under its permit on the calling (blocking) thread.
fn merge_under_permit<T>(
    loaded: DocState,
    permit: OwnedSemaphorePermit,
    merge: impl FnOnce(&DocState) -> Result<T, ()>,
) -> Result<T, ()> {
    // The permit lives for the whole merge, so a dropped request keeps its slot
    // until the merge actually ends, not until the future is dropped.
    let _permit = permit;
    merge(&loaded)
}

/// Loads the committed state of one document and merges it on a blocking thread, under one of
/// the merge slots. `then` reads the merged document there, still under the slot. No database
/// connection is held by then. Returns the generation the state was read at with its result.
pub(crate) async fn with_merged_state<T: Send + 'static>(
    state: &CrdtState,
    org_id: Uuid,
    asset_id: Uuid,
    then: impl FnOnce(&Doc) -> T + Send + 'static,
) -> Result<(i64, T), ApiError> {
    let permit = try_merge_permit(&state.merge_permits)?;
    let loaded = match state.store.load_state(org_id, asset_id).await {
        Ok(loaded) => loaded,
        Err(CrdtError::AssetNotFound) => return Err(ApiError::new(ErrorCode::NotFound)),
        Err(err) => return Err(ApiError::new(ErrorCode::Internal).with_cause(err)),
    };
    let generation = loaded.generation;
    let merged = tokio::task::spawn_blocking(move || {
        merge_under_permit(loaded, permit, |loaded| {
            merge_doc_state(loaded).map(|doc| then(&doc))
        })
    })
    .await;
    match merged {
        Ok(Ok(made)) => Ok((generation, made)),
        Ok(Err(())) => {
            Err(ApiError::new(ErrorCode::Internal)
                .with_cause("stored document state does not merge"))
        }
        Err(err) => Err(ApiError::new(ErrorCode::Internal).with_cause(err)),
    }
}

/// Takes one slot of `permits` without queueing: with none free the caller answers the
/// documented 503 at once, before any state is loaded.
pub(super) fn try_merge_permit(permits: &Arc<Semaphore>) -> Result<OwnedSemaphorePermit, ApiError> {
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
    let merged = with_merged_state(&state, session.ctx.org_id, asset_id, |doc| {
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default())
    })
    .await;
    match merged {
        Ok((generation, bytes)) => {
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
        Err(err) => err.into_response(),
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
        assert_eq!(
            err.retry_after(),
            Some(RETRY_AFTER_SECONDS),
            "the error envelope renders it as the Retry-After header"
        );
        let response = err.into_response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);

        drop(held);
        assert!(
            try_merge_permit(&permits).is_ok(),
            "a free slot is taken without queueing"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn merge_permit_is_held_until_the_blocking_merge_ends() {
        use std::sync::mpsc;

        let permits = Arc::new(Semaphore::new(1));
        let permit = Arc::clone(&permits).try_acquire_owned().unwrap();
        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let loaded = DocState {
            generation: 1,
            last_seq: 0,
            compacted_seq: 0,
            current_snapshot_id: None,
            snapshot: None,
            updates: Vec::new(),
        };
        let join = tokio::task::spawn_blocking(move || {
            merge_under_permit(loaded, permit, move |_loaded| {
                let _ = entered_tx.send(());
                let _ = release_rx.recv();
                Ok(vec![1])
            })
        });
        entered_rx.recv().unwrap();
        assert!(
            Arc::clone(&permits).try_acquire_owned().is_err(),
            "the only slot stays taken while the merge runs"
        );
        release_tx.send(()).unwrap();
        assert_eq!(join.await.unwrap().unwrap(), vec![1]);
        assert!(
            Arc::clone(&permits).try_acquire_owned().is_ok(),
            "the slot frees once the merge has ended"
        );
    }
}
