//! Chat domain service: conversations, rosters, contiguous message sequences, attachments,
//! and the transactional outbox dispatcher (W1-7).

mod admin_query;
mod archive;
mod attachment_input;
mod buzz_queries;
mod call_messages;
mod caller;
pub mod cards;
mod cursor;
mod cursor_w2;
mod error;
mod history_visibility;
mod hydrate;
mod lifecycle;
mod membership;
mod outbox;
mod ownership;
pub mod preview;
mod queries;
mod quotes;
pub mod reactions;
mod role_queries;
mod roles;
pub mod roster;
mod service;
mod types;
mod validation;

pub use admin_query::{AdminChatPageRequest, AdminChatRow, AdminChatState, parse_admin_chat_query};
pub use attachment_input::{
    AttachmentField, AttachmentInput, MAX_DURATION_MS, MAX_WAVEFORM_BARS, parse_attachment_ids,
    parse_attachment_objects,
};
pub use call_messages::{
    CALL_CARD_TYPE, CallOutcome, CallSystemMessage, insert_call_system_message,
    mark_call_card_ended,
};
pub use caller::Caller;
pub use cards::{
    CardActionContext, CardActionInput, CardCreateContext, CardCreated, CardError, CardHandler,
    CardOutcome, CardRegistry, CardRegistryError, CardRender,
};
pub use cursor::{
    MessageCursor, MessageDirection, MessagePageRequest, encode_cursor, parse_message_page,
};
pub use error::MessageError;
pub use lifecycle::{
    ConversationCloseReason, ConversationLifecycleHook, LifecycleHookError,
    NoopConversationLifecycleHook,
};
pub use membership::ChatMembershipHook;
pub use outbox::{
    ConversationOutboxHandler, Fanout, RealtimeEvent, process_one_outbox_row,
    register_outbox_handlers, run_dispatcher,
};
pub use roles::{GroupRole, parse_assignable_role, parse_user_id_field};
pub use service::{MessageService, PreparedChannel, PreparedDm, PreparedExtDm, PreparedSend};
pub use types::{
    Attachment, AttachmentTarget, Buzz, BuzzAck, BuzzRecipient, CardAction, CardActionStyle,
    CardField, CardView, Conversation, ConversationKind, ConversationOutcome, CreateChannelInput,
    GroupMentionNotice, Member, Message, MessageKind, MessageListParams, MessagePreview,
    PREVIEW_BODY_CHARS, Page, Peer, PendingBuzz, PreviewAttachment, QuotedAttachmentKind,
    QuotedMessage, Reaction, ReactionSet, ReadState, ResolvedMentionGroup, SendMessageInput,
    SendOutcome, SystemInfo, SystemMessageType, preview_body,
};
pub use validation::{
    MAX_ADD_MEMBERS_INPUT, MAX_ATTACHMENTS_PER_MESSAGE, MAX_BUZZ_RECIPIENTS,
    MAX_BUZZES_PER_MESSAGE, MAX_CHANNEL_MEMBERS_INPUT, MAX_CHANNEL_NAME_LEN, MAX_DESCRIPTION_LEN,
    MAX_IDEMPOTENCY_KEY_LEN, MAX_MENTIONS_PER_MESSAGE, MAX_MESSAGE_BODY_LEN, compute_request_hash,
    ext_dm_key, org_dm_key, validate_idempotency_key, validate_message_body,
};
