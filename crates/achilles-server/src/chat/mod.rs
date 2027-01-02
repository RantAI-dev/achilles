//! The W1-7 chat endpoints under `/v1/conversations*` and the realtime outbox fan-out bridge.
//!
//! HTTP wiring only — domain rules, SQL, and outbox logic live in `achilles-message`.

mod active_call;
mod admin;
mod archive;
mod buzz;
mod cards;
mod conversations;
mod dissolve;
pub(crate) mod doc_card;
mod history_setting;
mod members;
mod messages;
mod pins;
mod reactions;
mod threads;
mod types;

use std::sync::Arc;

use achilles_blobs::BlobService;
use achilles_core::calls::{ActiveCallReader, NoopActiveCallReader};
use achilles_core::error::{ApiError, FieldError};
use achilles_core::error_codes::ErrorCode;
use achilles_core::request_id::RequestId;
use achilles_meetings::recording_event_for_pages;
use achilles_message::{
    Caller, CardRegistry, ConversationLifecycleHook, Fanout, MessageService,
    NoopConversationLifecycleHook, RealtimeEvent,
};
use achilles_perm::PermissionService;
use achilles_realtime::gateway::Gateway;
use achilles_realtime::protocol::Event;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, FromRef, FromRequestParts};
use axum::http::header;
use axum::http::request::Parts;
use axum::http::{HeaderMap, Uri};
use serde::de::DeserializeOwned;
use serde_json::Value;
use sqlx::PgPool;
use tokio::sync::Notify;
use uuid::Uuid;

use crate::auth::{AuthState, Session};

/// Largest request body accepted by `/v1/conversations*` (decision 15).
const MAX_CHAT_BODY_BYTES: usize = 64 * 1024;
const S3_UNAVAILABLE_RETRY_AFTER_SECS: u64 = 60;

/// Shared state for `/v1/conversations*` handlers.
#[derive(Clone)]
pub struct ChatState {
    pub(crate) auth: AuthState,
    pool: PgPool,
    perm: Arc<dyn PermissionService>,
    notify: Arc<Notify>,
    blobs: Option<Arc<BlobService>>,
    cards: Arc<CardRegistry>,
    lifecycle_hook: Arc<dyn ConversationLifecycleHook>,
    active_call_reader: Arc<dyn ActiveCallReader>,
}

impl ChatState {
    /// Creates [`ChatState`] sharing `pool`, `perm`, `notify`, and optional `blobs` with the server.
    /// Card handlers default to [`CardRegistry::with_builtins`].
    #[must_use]
    pub fn new(
        auth: AuthState,
        pool: PgPool,
        perm: Arc<dyn PermissionService>,
        notify: Arc<Notify>,
        blobs: Option<Arc<BlobService>>,
    ) -> Self {
        Self {
            auth,
            pool,
            perm,
            notify,
            blobs,
            cards: Arc::new(CardRegistry::with_builtins()),
            lifecycle_hook: Arc::new(NoopConversationLifecycleHook),
            active_call_reader: Arc::new(NoopActiveCallReader),
        }
    }

    /// Replaces the card registry that every message service built from this state uses.
    #[must_use]
    pub fn with_card_registry(mut self, cards: Arc<CardRegistry>) -> Self {
        self.cards = cards;
        self
    }

    /// Sets the conversation lifecycle hook forwarded to every [`MessageService`].
    #[must_use]
    pub fn with_lifecycle_hook(mut self, hook: Arc<dyn ConversationLifecycleHook>) -> Self {
        self.lifecycle_hook = hook;
        self
    }

    /// Sets the active-call reader forwarded to every [`MessageService`].
    #[must_use]
    pub fn with_active_call_reader(mut self, reader: Arc<dyn ActiveCallReader>) -> Self {
        self.active_call_reader = reader;
        self
    }

    /// The user-group service the send path uses to resolve `@group` mentions (W2-12).
    pub(crate) fn user_group_service(&self) -> achilles_contacts::user_groups::UserGroupService {
        achilles_contacts::user_groups::UserGroupService::new(self.pool.clone())
    }

    pub(crate) fn message_service(&self) -> MessageService {
        MessageService::new(
            self.pool.clone(),
            Arc::clone(&self.perm),
            Arc::clone(&self.notify),
        )
        .with_card_registry(Arc::clone(&self.cards))
        .with_lifecycle_hook(Arc::clone(&self.lifecycle_hook))
        .with_active_call_reader(Arc::clone(&self.active_call_reader))
    }
}

impl FromRef<ChatState> for AuthState {
    fn from_ref(state: &ChatState) -> Self {
        state.auth.clone()
    }
}

/// Authenticated chat caller extracted from the session cookie and request correlation id.
pub struct ChatCaller(pub Caller);

impl FromRequestParts<ChatState> for ChatCaller {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &ChatState,
    ) -> Result<Self, Self::Rejection> {
        let session = Session::from_request_parts(parts, &state.auth).await?;
        let request_id = parts.extensions.get::<RequestId>().cloned();
        Ok(Self(Caller::from_session(&session.ctx, request_id)))
    }
}

/// Extracts the configured [`BlobService`], or answers `503 unavailable` with `Retry-After: 60`.
pub(crate) struct ReadyChatBlobService(pub Arc<BlobService>);

impl FromRequestParts<ChatState> for ReadyChatBlobService {
    type Rejection = ApiError;

    async fn from_request_parts(
        _parts: &mut Parts,
        state: &ChatState,
    ) -> Result<Self, Self::Rejection> {
        state.blobs.clone().map(Self).ok_or_else(|| {
            ApiError::new(ErrorCode::Unavailable)
                .with_retry_after(S3_UNAVAILABLE_RETRY_AFTER_SECS)
                .with_cause("S3 object storage is not configured")
        })
    }
}

/// [`Fanout`] implementation backed by [`Gateway::publish_to_user`].
pub(crate) struct GatewayFanout {
    gateway: Arc<Gateway>,
}

impl GatewayFanout {
    pub(crate) fn new(gateway: Arc<Gateway>) -> Self {
        Self { gateway }
    }
}

impl Fanout for GatewayFanout {
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: RealtimeEvent) {
        self.gateway
            .publish_to_user(org_id, user_id, for_pages(event));
    }
}

/// The event as the sockets of a person get it.
fn for_pages(event: RealtimeEvent) -> Event {
    Event {
        id: event.id,
        data: recording_event_for_pages(&event.event_type, event.data),
        event_type: event.event_type,
        occurred_at: event.occurred_at,
        tenant_id: event.tenant_id,
    }
}

/// All `/v1/conversations*` routes with a 64 KiB body limit.
pub(crate) fn router() -> Router<ChatState> {
    Router::new()
        .merge(conversations::router())
        .merge(members::router())
        .merge(cards::router())
        .merge(messages::router())
        .merge(threads::router())
        .merge(reactions::router())
        .merge(pins::router())
        .merge(buzz::router())
        .merge(archive::router())
        .merge(history_setting::router())
        .merge(dissolve::router())
        .merge(admin::router())
        .layer(DefaultBodyLimit::max(MAX_CHAT_BODY_BYTES))
}

/// OpenAPI paths and schemas for all chat endpoints.
pub(crate) fn openapi() -> utoipa::openapi::OpenApi {
    use utoipa::OpenApi as _;
    let mut doc = conversations::ConversationsDoc::openapi();
    doc.merge(members::MembersDoc::openapi());
    doc.merge(cards::CardsDoc::openapi());
    doc.merge(messages::MessagesDoc::openapi());
    doc.merge(threads::ThreadsDoc::openapi());
    doc.merge(reactions::ReactionsDoc::openapi());
    doc.merge(pins::PinsDoc::openapi());
    doc.merge(buzz::BuzzDoc::openapi());
    doc.merge(archive::ArchiveDoc::openapi());
    doc.merge(history_setting::HistorySettingDoc::openapi());
    doc.merge(dissolve::DissolveDoc::openapi());
    doc.merge(admin::AdminDoc::openapi());
    doc
}

pub(crate) fn parse_path_uuid(param: &str, raw: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw).map_err(|_| {
        ApiError::invalid(vec![FieldError {
            field: param.to_owned(),
            code: "invalid_format".to_owned(),
            message: "Use a valid UUID.".to_owned(),
        }])
    })
}

pub(crate) fn parse_json_value(headers: &HeaderMap, bytes: &Bytes) -> Result<Value, ApiError> {
    if !has_json_content_type(headers) {
        return Err(ApiError::new(ErrorCode::UnsupportedMediaType));
    }
    serde_json::from_slice::<Value>(bytes).map_err(|_| {
        ApiError::new(ErrorCode::InvalidRequest).with_message("The request body is not valid JSON.")
    })
}

pub(crate) fn deserialize_value<T: DeserializeOwned>(value: Value) -> Result<T, ApiError> {
    serde_json::from_value::<T>(value).map_err(|_| {
        ApiError::new(ErrorCode::InvalidRequest).with_message("The request body is not valid.")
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

pub(crate) fn query_param(uri: &Uri, name: &str) -> Option<String> {
    let query = uri.query()?;
    let mut found = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == name {
            found = Some(decode_query_value(v));
        }
    }
    found
}

fn decode_query_value(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while let Some(&b) = bytes.get(i) {
        if b == b'+' {
            out.push(b' ');
            i += 1;
        } else if b == b'%'
            && let (Some(&hi), Some(&lo)) = (bytes.get(i + 1), bytes.get(i + 2))
            && let (Some(hi), Some(lo)) = (hex_val(hi), hex_val(lo))
        {
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(b);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_owned())
}

pub(crate) fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_recording_event_says_what_the_api_says_whoever_wrote_it() {
        let data = |is_enforced: bool| json!({ "recordingId": "r", "status": "recording", "isConsentEnforced": is_enforced, "isOptIn": true });
        for is_enforced in [true, false] {
            let event = for_pages(RealtimeEvent {
                id: Uuid::now_v7(),
                event_type: "meeting.recording_changed".to_owned(),
                occurred_at: std::time::SystemTime::now(),
                tenant_id: Uuid::now_v7(),
                data: data(is_enforced),
            });
            assert_eq!(event.data, data(false));
        }
    }
}
