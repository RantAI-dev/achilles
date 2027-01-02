//! `POST /v1/conversations/{conversationId}/docs`: an empty Doc the members of a chat can edit.
//! No message is copied into it (docs/doc-comments.md "Documents created from a chat").

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_contacts::Caller;
use achilles_core::asset_kind::AssetKind;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_core::idempotency::{
    IdempotencyHeader, extract_idempotency_header, validate_optional_idempotency_header,
};
use achilles_db::idempotency::{
    DEFAULT_IDEMPOTENCY_TTL_SECS, IdempotencyClaim, SCOPE_CHAT_DOC_CREATE, claim_idempotency_key,
};
use achilles_message::{CardRegistry, MessageService};
use achilles_workspace::assets::valid_title;
use achilles_workspace::{WorkspaceCaller, WorkspaceError};
use axum::Json;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2_011::{Digest, Sha256};
use sqlx::{PgConnection, Postgres, Transaction};
use uuid::Uuid;

use crate::body_limit::DOCS_BODY_MAX_BYTES;
use crate::chat::doc_card::{DOC_CARD_TYPE, DocCardInput, register_doc_card};
use crate::middleware::ErrorEnvelope;
use crate::org::{OrgCaller, OrgState};
use crate::workspace::{AssetResponse, read_json_exact_within, workspace_caller};

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(create_doc_from_chat),
    components(schemas(CreateChatDocRequest, ChatDocResponse))
)]
pub(super) struct FromChatDoc;

/// Request body for creating a document from a chat.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateChatDocRequest {
    // Untyped, so a wrong type is reported on `/title` together with the key.
    #[serde(default)]
    #[schema(value_type = String, required = true)]
    title: Option<Value>,
}

/// The new document and who in the chat can reach it, not counting the caller.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatDocResponse {
    asset: AssetResponse,
    /// Active members of the caller's organization who are not guests.
    members_with_access: i64,
    /// Guests and people of other organizations: each needs a direct share.
    members_without_access: i64,
}

fn database(err: sqlx::Error) -> ApiError {
    ApiError::from(WorkspaceError::from(err))
}

/// Judges the caller before the body is read: not in the chat is `404`, then a guest is `403`.
/// Returns the chat's hosting organization.
async fn chat_host_org(
    state: &OrgState,
    caller: &Caller,
    conversation_id: Uuid,
) -> Result<Option<Uuid>, ApiError> {
    let host: Option<Option<Uuid>> = sqlx::query_scalar(
        "SELECT c.org_id FROM conversations c \
         JOIN conversation_members cm ON cm.conversation_id = c.id \
         WHERE c.id = $1 AND cm.org_id = $2 AND cm.user_id = $3",
    )
    .bind(conversation_id)
    .bind(caller.org_id)
    .bind(caller.user_id)
    .fetch_optional(state.pool())
    .await
    .map_err(database)?;
    let host = host.ok_or_else(|| ApiError::new(ErrorCode::NotFound))?;
    if caller.role == OrgRole::Guest {
        return Err(ApiError::new(ErrorCode::PermissionDenied));
    }
    Ok(host)
}

/// The key and the body, reported together.
fn validate(
    header: IdempotencyHeader<'_>,
    req: CreateChatDocRequest,
) -> Result<(String, Option<String>), ApiError> {
    let mut errors = Vec::new();
    let title = match req.title {
        Some(Value::String(raw)) => valid_title(&raw),
        _ => Err(WorkspaceError::field(
            "/title",
            "invalid",
            "Title must be between 1 and 255 characters.",
        )),
    };
    let title = match title {
        Ok(title) => title,
        Err(WorkspaceError::Invalid(mut found)) => {
            errors.append(&mut found);
            String::new()
        }
        Err(err) => return Err(err.into()),
    };
    let key = validate_optional_idempotency_header(header, &mut errors);
    if errors.is_empty() {
        Ok((title, key))
    } else {
        Err(ApiError::invalid(errors))
    }
}

/// The chat id has a fixed width, so the two parts cannot run into each other.
fn request_hash(conversation_id: Uuid, title: &str) -> [u8; 32] {
    Sha256::new()
        .chain_update(conversation_id.as_bytes())
        .chain_update(title.as_bytes())
        .finalize()
        .into()
}

/// The active people of the chat other than the caller: those the chat's grant reaches, and
/// those it does not (guests never expand it, other organizations hold no tuple here).
async fn member_counts(
    conn: &mut PgConnection,
    caller: &Caller,
    conversation_id: Uuid,
) -> Result<(i64, i64), sqlx::Error> {
    sqlx::query_as(
        "SELECT count(*) FILTER (WHERE cm.org_id = $2 AND om.role <> 'guest'), \
                count(*) FILTER (WHERE cm.org_id <> $2 OR om.role = 'guest') \
         FROM conversation_members cm \
         JOIN org_members om ON om.org_id = cm.org_id AND om.user_id = cm.user_id \
         JOIN users u ON u.id = cm.user_id \
         WHERE cm.conversation_id = $1 AND (cm.org_id, cm.user_id) <> ($2, $3) \
           AND om.deactivated_at IS NULL AND u.status = 'active'",
    )
    .bind(conversation_id)
    .bind(caller.org_id)
    .bind(caller.user_id)
    .fetch_one(conn)
    .await
}

/// Posts the card. It takes the chat's counter lock, refuses an archived chat, and its
/// read-cursor update finds no roster row for a caller removed meanwhile (`404`): either
/// refusal drops the transaction with everything in it.
async fn post_card(
    state: &OrgState,
    tx: &mut Transaction<'_, Postgres>,
    caller: &WorkspaceCaller,
    conversation_id: Uuid,
    asset_id: Uuid,
    title: &str,
) -> Result<(), ApiError> {
    let creator_name: String = sqlx::query_scalar("SELECT display_name FROM users WHERE id = $1")
        .bind(caller.user_id)
        .fetch_one(&mut **tx)
        .await
        .map_err(database)?;
    // Its own registry: posting must not depend on how the chat routes were assembled.
    let mut cards = CardRegistry::new();
    register_doc_card(&mut cards)
        .map_err(|err| ApiError::new(ErrorCode::Internal).with_cause(err))?;
    let messages = MessageService::new(
        state.pool().clone(),
        Arc::clone(state.perm()),
        state.outbox_wake().unwrap_or_default(),
    )
    .with_card_registry(Arc::new(cards));
    let sender = achilles_message::Caller {
        user_id: caller.user_id,
        org_id: caller.org_id,
        role: caller.role,
        request_id: caller.request_id.clone(),
    };
    let input = DocCardInput {
        asset_id,
        title: title.to_owned(),
        creator_name,
    };
    messages
        .post_card_in_tx(
            tx,
            &sender,
            conversation_id,
            DOC_CARD_TYPE,
            json!(input),
            Some(format!("{DOC_CARD_TYPE}.{asset_id}")),
        )
        .await?;
    Ok(())
}

/// A replay posts no card, so nothing else judges the chat again: a creator removed while it
/// waited must not learn who is in the chat now. The lock holds a removal off until commit.
async fn lock_roster_row(
    conn: &mut PgConnection,
    caller: &Caller,
    conversation_id: Uuid,
) -> Result<(), ApiError> {
    sqlx::query(
        "SELECT 1 FROM conversation_members \
         WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 FOR KEY SHARE",
    )
    .bind(conversation_id)
    .bind(caller.org_id)
    .bind(caller.user_id)
    .fetch_optional(conn)
    .await
    .map_err(database)?
    .map(drop)
    .ok_or_else(|| ApiError::new(ErrorCode::NotFound))
}

/// One transaction: the key, the Workspace rows, then the chat counter. Nothing inside it asks
/// the pool for a second connection.
async fn create(
    state: &OrgState,
    caller: &Caller,
    conversation_id: Uuid,
    host_org_id: Option<Uuid>,
    title: &str,
    key: Option<&str>,
) -> Result<ChatDocResponse, ApiError> {
    // Outsiders decide who is a member of a chat they host, so they would decide who in this
    // organization can edit the document.
    if host_org_id != Some(caller.org_id) {
        return Err(ApiError::from(WorkspaceError::Conflict(
            "Another organization hosts this chat. Create the document from a chat of your own.",
        )));
    }
    let workspace = state.workspace_service();
    let actor = workspace_caller(caller);
    let mut asset_id = Uuid::now_v7();
    let mut tx = achilles_db::begin_request(state.pool())
        .await
        .map_err(database)?;
    let mut replay = false;
    if let Some(key) = key {
        let hash = request_hash(conversation_id, title);
        let claim = claim_idempotency_key(
            &mut tx,
            caller.org_id,
            caller.user_id,
            SCOPE_CHAT_DOC_CREATE,
            key,
            &hash,
            asset_id,
            DEFAULT_IDEMPOTENCY_TTL_SECS,
        )
        .await
        .map_err(database)?;
        match claim {
            IdempotencyClaim::Claimed => {}
            IdempotencyClaim::Replay(existing) => {
                asset_id = existing;
                replay = true;
            }
            IdempotencyClaim::HashMismatch => {
                return Err(ApiError::from(WorkspaceError::Conflict(
                    "Idempotency-Key was already used for a different request.",
                )));
            }
        }
    }
    // Either way the membership is locked and judged again; the session's copy may be stale.
    let actor = if replay {
        let locked = workspace.lock_chat_doc_creator(&mut tx, &actor).await?;
        lock_roster_row(&mut tx, caller, conversation_id).await?;
        locked
    } else {
        workspace
            .create_chat_doc(&mut tx, &actor, asset_id, title, conversation_id)
            .await?
    };
    // Read before the card, so the chat's counter is held as briefly as possible.
    let view = workspace.asset_view_on(&mut tx, &actor, asset_id).await?;
    if !replay {
        post_card(state, &mut tx, &actor, conversation_id, asset_id, title).await?;
    }
    let (members_with_access, members_without_access) =
        member_counts(&mut tx, caller, conversation_id)
            .await
            .map_err(database)?;
    tx.commit().await.map_err(database)?;
    if !replay && let Some(wake) = state.outbox_wake() {
        wake.notify_one();
    }
    Ok(ChatDocResponse {
        asset: AssetResponse::from(view),
        members_with_access,
        members_without_access,
    })
}

/// Creates an empty document from a chat; the chat's members get Editor.
#[utoipa::path(
    post,
    context_path = "/v1/conversations",
    path = "/{conversationId}/docs",
    params(
        ("conversationId" = String, Path, description = "Conversation ID (UUID)"),
        ("Idempotency-Key" = Option<String>, Header, description = "Optional; 1-128 chars of [A-Za-z0-9._-], not starting with sys."),
    ),
    request_body = CreateChatDocRequest,
    responses(
        (status = 201, description = "Document created, or the one this key created before", body = ChatDocResponse),
        (status = 400, description = "Invalid conversationId, body or Idempotency-Key", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Guest caller", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found or caller is not a member", body = ErrorEnvelope),
        (status = 409, description = "Chat hosted by another organization or archived, Idempotency-Key reused, storage limit reached, or a document kind closed here", body = ErrorEnvelope),
    )
)]
pub(crate) async fn create_doc_from_chat(
    State(state): State<OrgState>,
    OrgCaller(caller): OrgCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let conversation_id = match crate::chat::parse_path_uuid("conversationId", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let host_org_id = match chat_host_org(&state, &caller, conversation_id).await {
        Ok(host) => host,
        Err(err) => return err.into_response(),
    };
    // Behind the visible-chat and guest answers, ahead of the body, the key and any
    // replay: a closed kind refuses the same way on every attempt.
    if state.workspace_service().hooks().is_closed(AssetKind::Doc) {
        return ApiError::from(WorkspaceError::KindClosed).into_response();
    }
    let req: CreateChatDocRequest =
        match read_json_exact_within(&headers, body, DOCS_BODY_MAX_BYTES).await {
            Ok(req) => req,
            Err(err) => return err.into_response(),
        };
    let (title, key) = match validate(extract_idempotency_header(&headers), req) {
        Ok(valid) => valid,
        Err(err) => return err.into_response(),
    };
    let key = key.as_deref();
    match create(&state, &caller, conversation_id, host_org_id, &title, key).await {
        Ok(created) => (StatusCode::CREATED, Json(created)).into_response(),
        Err(err) => err.into_response(),
    }
}
