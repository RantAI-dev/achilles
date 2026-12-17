//! Message send/history, read cursor updates, and conversation attachment downloads.

use achilles_blobs::Caller as BlobCaller;
use achilles_contacts::ContactsError;
use achilles_core::error::{ApiError, FieldError};
use achilles_message::{
    AttachmentInput, Caller as MessageCaller, MAX_MENTIONS_PER_MESSAGE, MessageError,
    MessageListParams, ResolvedMentionGroup, SendMessageInput, parse_attachment_ids,
    parse_attachment_objects,
};
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;
use uuid::Uuid;

use super::types::{
    AttachmentResponse, GroupMentionNoticeResponse, MarkReadRequest, MarkReadResponse, MessageKind,
    MessagePageResponse, MessageResponse, ReactionResponse, SendAttachmentRequest,
    SendMessageRequest,
};
use super::{
    ChatCaller, ChatState, ReadyChatBlobService, deserialize_value, parse_json_value,
    parse_path_uuid, query_param,
};
use crate::blobs::handlers::DownloadBlobResponse;
use crate::middleware::ErrorEnvelope;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(send_message, list_messages, mark_read, download_attachment),
    components(schemas(
        AttachmentResponse,
        SendAttachmentRequest,
        MessageKind,
        ReactionResponse,
        MessageResponse,
        GroupMentionNoticeResponse,
        MessagePageResponse,
        SendMessageRequest,
        MarkReadRequest,
        MarkReadResponse,
    ))
)]
pub(super) struct MessagesDoc;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawSendMessageRequest {
    body: String,
    attachment_ids: Option<Vec<String>>,
    attachments: Option<Value>,
    thread_root_id: Option<Value>,
    mention_user_ids: Option<Value>,
    mention_group_ids: Option<Value>,
    has_mention_all: Option<Value>,
    reply_to_message_id: Option<Value>,
}

pub(super) fn router() -> Router<ChatState> {
    Router::new()
        .route(
            "/v1/conversations/{id}/messages",
            get(list_messages).post(send_message),
        )
        .route("/v1/conversations/{id}/read", put(mark_read))
        .route(
            "/v1/conversations/{id}/attachments/{blobId}/download",
            get(download_attachment),
        )
}

/// Sends a message to a conversation with `Idempotency-Key` protection.
#[utoipa::path(
    post,
    path = "/v1/conversations/{id}/messages",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("Idempotency-Key" = String, Header, description = "1-128 chars of [A-Za-z0-9._-]"),
    ),
    request_body = SendMessageRequest,
    responses(
        (status = 201, description = "Message created or replayed", body = MessageResponse),
        (status = 400, description = "Invalid body, attachments, attachmentIds, or Idempotency-Key", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "ext_dm contact no longer active or origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found", body = ErrorEnvelope),
        (status = 409, description = "Idempotency-Key reused with a different request", body = ErrorEnvelope),
    )
)]
pub(crate) async fn send_message(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };

    let service = state.message_service();
    // Decision 14: PermissionService::check and ext_dm contact rule run before body validation.
    if let Err(err) = service.check_send_access(&caller, id).await {
        return ApiError::from(err).into_response();
    }

    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let req: RawSendMessageRequest = match deserialize_value(value) {
        Ok(r) => r,
        Err(err) => return err.into_response(),
    };

    // Guest `@all` check runs after JSON parsing and before field validation (docs/chat.md).
    if caller.is_guest() && matches!(req.has_mention_all, Some(Value::Bool(true))) {
        return ApiError::from(MessageError::PermissionDenied).into_response();
    }

    let thread_root_id = match req.thread_root_id {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s),
        // Non-string values (e.g. numbers) report `/threadRootId` via UUID validation.
        Some(_) => Some(String::new()),
    };

    let mut pre_errors = Vec::new();
    let attachments = parse_send_attachments(req.attachment_ids, req.attachments, &mut pre_errors);
    // `replyToMessageId` (W2-17): a string is parsed with the other field errors; `null` is absent.
    let reply_to_message_id = match req.reply_to_message_id {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s),
        Some(_) => {
            pre_errors.push(FieldError {
                field: "/replyToMessageId".to_owned(),
                code: "invalid_type".to_owned(),
                message: "replyToMessageId must be a string.".to_owned(),
            });
            None
        }
    };
    let has_mention_all = match req.has_mention_all {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => b,
        Some(_) => {
            pre_errors.push(FieldError {
                field: "/hasMentionAll".to_owned(),
                code: "invalid".to_owned(),
                message: "hasMentionAll must be a boolean.".to_owned(),
            });
            false
        }
    };
    let mention_user_ids = parse_raw_mention_ids(req.mention_user_ids, &mut pre_errors);
    let mention_group_ids = parse_raw_mention_group_ids(req.mention_group_ids, &mut pre_errors);
    // One query resolves every named group. It reads each named group's member rows, so its cost
    // follows the group sizes (at most 10 groups), not the conversation size alone (W2-15).
    let mention_groups = if mention_group_ids.is_empty() {
        Vec::new()
    } else {
        let conversation_members = match service.conversation_member_user_ids(&caller, id).await {
            Ok(members) => members,
            Err(err) => return ApiError::from(err).into_response(),
        };
        match resolve_mention_groups(&state, &caller, &mention_group_ids, &conversation_members)
            .await
        {
            Ok(groups) => groups,
            Err(err) => return err.into_response(),
        }
    };

    let idempotency_key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    let input = SendMessageInput {
        body: req.body,
        attachment_ids: attachments,
        idempotency_key,
        thread_root_id,
        mention_user_ids,
        has_mention_all,
        mention_groups,
    };

    match service
        .send_message_quoting_outcome(&caller, id, input, pre_errors, reply_to_message_id)
        .await
    {
        Ok(outcome) => {
            let mut response = MessageResponse::from(outcome.message);
            response.group_mention_notices = outcome
                .group_mention_notices
                .into_iter()
                .map(GroupMentionNoticeResponse::from)
                .collect();
            (StatusCode::CREATED, Json(response)).into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// The `attachmentIds` or the `attachments` of a send as one list. Both at once is `/attachments`
/// `invalid`.
fn parse_send_attachments(
    ids: Option<Vec<String>>,
    objects: Option<Value>,
    errors: &mut Vec<FieldError>,
) -> Vec<AttachmentInput> {
    match (ids, objects) {
        (None, None) => Vec::new(),
        (Some(ids), None) => parse_attachment_ids(&ids, errors),
        (None, Some(objects)) => parse_attachment_objects(&objects, errors),
        (Some(_), Some(_)) => {
            errors.push(FieldError {
                field: "/attachments".to_owned(),
                code: "invalid".to_owned(),
                message: "Send attachments or attachmentIds, not both.".to_owned(),
            });
            Vec::new()
        }
    }
}

/// Most user groups one message may mention (docs/chat.md "W2-12 additions").
const MAX_MENTION_GROUPS: usize = 10;

fn parse_raw_mention_group_ids(raw: Option<Value>, errors: &mut Vec<FieldError>) -> Vec<Uuid> {
    match raw {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => {
            if items.len() > MAX_MENTION_GROUPS {
                errors.push(FieldError {
                    field: "/mentionGroupIds".to_owned(),
                    code: "too_many".to_owned(),
                    message: "Mention at most 10 groups per message.".to_owned(),
                });
                return Vec::new();
            }
            let mut ids: Vec<Uuid> = Vec::with_capacity(items.len());
            let mut seen = HashSet::with_capacity(items.len());
            for (index, item) in items.iter().enumerate() {
                match item.as_str().and_then(|s| Uuid::parse_str(s).ok()) {
                    Some(id) if seen.insert(id) => ids.push(id),
                    Some(_) => errors.push(FieldError {
                        field: format!("/mentionGroupIds/{index}"),
                        code: "duplicate".to_owned(),
                        message: "Duplicate group id.".to_owned(),
                    }),
                    None => errors.push(FieldError {
                        field: format!("/mentionGroupIds/{index}"),
                        code: "invalid".to_owned(),
                        message: "Use a valid UUID.".to_owned(),
                    }),
                }
            }
            ids
        }
        Some(_) => {
            errors.push(FieldError {
                field: "/mentionGroupIds".to_owned(),
                code: "invalid".to_owned(),
                message: "mentionGroupIds must be an array of group ids.".to_owned(),
            });
            Vec::new()
        }
    }
}

/// Resolves each group the client named (W2-12). Returns one entry per requested id, in request
/// order. A group the sender cannot see, or that was deleted, has `visible: false` and no members,
/// so it stays plain text and notifies nobody. A guest sender sees no group.
async fn resolve_mention_groups(
    state: &ChatState,
    caller: &MessageCaller,
    group_ids: &[Uuid],
    conversation_member_ids: &[Uuid],
) -> Result<Vec<ResolvedMentionGroup>, ApiError> {
    let contacts_caller = achilles_contacts::Caller {
        user_id: caller.user_id,
        org_id: caller.org_id,
        role: caller.role,
        request_id: caller.request_id.clone(),
    };
    let visible = match state
        .user_group_service()
        .resolve_mention_groups(&contacts_caller, group_ids, conversation_member_ids)
        .await
    {
        Ok(groups) => groups,
        Err(ContactsError::NotFound | ContactsError::PermissionDenied) => Vec::new(),
        Err(err) => return Err(ApiError::from(err)),
    };
    Ok(group_ids
        .iter()
        .map(
            |&group_id| match visible.iter().find(|v| v.group_id == group_id) {
                Some(v) => ResolvedMentionGroup {
                    group_id,
                    visible: true,
                    member_ids: v.member_ids.clone(),
                    outside_count: v.outside_count,
                },
                None => ResolvedMentionGroup {
                    group_id,
                    visible: false,
                    member_ids: Vec::new(),
                    outside_count: 0,
                },
            },
        )
        .collect())
}

fn parse_raw_mention_ids(raw: Option<Value>, errors: &mut Vec<FieldError>) -> Vec<String> {
    match raw {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => {
            if items.len() > MAX_MENTIONS_PER_MESSAGE {
                errors.push(FieldError {
                    field: "/mentionUserIds".to_owned(),
                    code: "too_many".to_owned(),
                    message: "Mention at most 50 users per message.".to_owned(),
                });
                return Vec::new();
            }
            items
                .into_iter()
                .map(|v| match v {
                    Value::String(s) => s,
                    _ => String::new(),
                })
                .collect()
        }
        Some(_) => {
            errors.push(FieldError {
                field: "/mentionUserIds".to_owned(),
                code: "invalid".to_owned(),
                message: "mentionUserIds must be an array of user ids.".to_owned(),
            });
            Vec::new()
        }
    }
}

/// Lists messages in a conversation, always ascending by `seq`.
#[utoipa::path(
    get,
    path = "/v1/conversations/{id}/messages",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("afterSeq" = Option<String>, Query, description = "Return messages with seq > N"),
        ("beforeSeq" = Option<String>, Query, description = "Return messages with seq < N"),
        ("cursor" = Option<String>, Query, description = "Opaque cursor bound to this conversation"),
        ("limit" = Option<String>, Query, description = "Page size (1..=100, default 50)"),
    ),
    responses(
        (status = 200, description = "Page of messages ascending by seq", body = MessagePageResponse),
        (status = 400, description = "Invalid id or query parameters", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn list_messages(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    Path(raw_id): Path<String>,
    uri: Uri,
) -> Response {
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let params = MessageListParams {
        after_seq: query_param(&uri, "afterSeq"),
        before_seq: query_param(&uri, "beforeSeq"),
        cursor: query_param(&uri, "cursor"),
        limit: query_param(&uri, "limit"),
    };
    match state
        .message_service()
        .list_messages(&caller, id, &params)
        .await
    {
        Ok(page) => (StatusCode::OK, Json(MessagePageResponse::from(page))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Moves the caller's read cursor monotonically forward up to `lastSeq`.
#[utoipa::path(
    put,
    path = "/v1/conversations/{id}/read",
    params(("id" = String, Path, description = "Conversation id")),
    request_body = MarkReadRequest,
    responses(
        (status = 200, description = "Updated read state", body = MarkReadResponse),
        (status = 400, description = "Invalid id or lastReadSeq", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 403, description = "Request origin disallowed", body = ErrorEnvelope),
        (status = 404, description = "Conversation not found", body = ErrorEnvelope),
    )
)]
pub(crate) async fn mark_read(
    State(state): State<ChatState>,
    ChatCaller(caller): ChatCaller,
    Path(raw_id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };

    let service = state.message_service();
    if let Err(err) = service.check_read_access(&caller, id).await {
        return ApiError::from(err).into_response();
    }

    let value = match parse_json_value(&headers, &bytes) {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let last_read_seq = match parse_last_read_seq(&value) {
        Ok(seq) => seq,
        Err(err) => return err.into_response(),
    };

    match service.mark_read(&caller, id, last_read_seq).await {
        Ok(read) => (StatusCode::OK, Json(MarkReadResponse::from(read))).into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Issues a presigned download URL for a blob attached to a message in this conversation.
#[utoipa::path(
    get,
    path = "/v1/conversations/{id}/attachments/{blobId}/download",
    params(
        ("id" = String, Path, description = "Conversation id"),
        ("blobId" = String, Path, description = "Attached blob id"),
    ),
    responses(
        (
            status = 200,
            description = "Presigned download URL",
            body = DownloadBlobResponse,
            headers(("Cache-Control" = String, description = "no-store"))
        ),
        (status = 400, description = "Malformed id or blobId", body = ErrorEnvelope),
        (status = 401, description = "No live session", body = ErrorEnvelope),
        (status = 404, description = "Conversation or attachment not found", body = ErrorEnvelope),
        (
            status = 503,
            description = "Blob storage is not configured",
            body = ErrorEnvelope,
            headers(("Retry-After" = String, description = "Seconds to wait before retrying"))
        ),
    )
)]
pub(crate) async fn download_attachment(
    ChatCaller(caller): ChatCaller,
    ReadyChatBlobService(blobs): ReadyChatBlobService,
    State(state): State<ChatState>,
    Path((raw_id, raw_blob_id)): Path<(String, String)>,
) -> Response {
    let id = match parse_path_uuid("id", &raw_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    let blob_id = match parse_path_uuid("blobId", &raw_blob_id) {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };

    let target = match state
        .message_service()
        .resolve_attachment_download(&caller, id, blob_id)
        .await
    {
        Ok(target) => target,
        Err(err) => return ApiError::from(err).into_response(),
    };

    let blob_caller = BlobCaller {
        org_id: caller.org_id,
        user_id: caller.user_id,
        is_guest: caller.is_guest(),
        request_id: caller.request_id,
    };
    match blobs
        .download_attachment(&blob_caller, target.blob_org_id, target.blob_id)
        .await
    {
        Ok(downloaded) => (
            StatusCode::OK,
            [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
            Json(DownloadBlobResponse::from(downloaded)),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// Validates `{ lastReadSeq }` by hand per decision 17 so floats, strings, nulls, negatives, or
/// missing fields all report field `/lastReadSeq`.
fn parse_last_read_seq(value: &Value) -> Result<i64, ApiError> {
    let Some(obj) = value.as_object() else {
        return Err(ApiError::from(MessageError::field(
            "/lastReadSeq",
            "invalid",
            "Request body must be a JSON object.",
        )));
    };
    for key in obj.keys() {
        if key != "lastReadSeq" {
            return Err(ApiError::from(MessageError::field(
                &format!("/{key}"),
                "unknown_field",
                "Unknown request field.",
            )));
        }
    }
    match obj.get("lastReadSeq") {
        Some(Value::Number(n)) => match n.as_i64() {
            Some(seq) if seq >= 0 => Ok(seq),
            _ => Err(ApiError::from(MessageError::field(
                "/lastReadSeq",
                "invalid",
                "lastReadSeq must be a non-negative integer.",
            ))),
        },
        _ => Err(ApiError::from(MessageError::field(
            "/lastReadSeq",
            "invalid",
            "lastReadSeq must be a non-negative integer.",
        ))),
    }
}
