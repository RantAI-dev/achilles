//! Domain types for conversations, messages, rosters, pagination, and events.

use serde::{Deserialize, Serialize, Serializer};
use uuid::Uuid;

use crate::attachment_input::AttachmentInput;
use crate::roles::GroupRole;

/// Kind of conversation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationKind {
    Channel,
    Dm,
    ExtDm,
}

/// Kind of message.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageKind {
    Text,
    System,
    Card,
}

impl MessageKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::System => "system",
            Self::Card => "card",
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw {
            "text" => Some(Self::Text),
            "system" => Some(Self::System),
            "card" => Some(Self::Card),
            _ => None,
        }
    }
}

impl ConversationKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Channel => "channel",
            Self::Dm => "dm",
            Self::ExtDm => "ext_dm",
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw {
            "channel" => Some(Self::Channel),
            "dm" => Some(Self::Dm),
            "ext_dm" => Some(Self::ExtDm),
            _ => None,
        }
    }
}

/// The other member of a `dm` or `ext_dm` conversation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Peer {
    #[serde(serialize_with = "uuid_string")]
    pub user_id: Uuid,
    pub display_name: String,
}

/// A conversation as seen by a specific caller or recipient.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    #[serde(serialize_with = "uuid_string")]
    pub id: Uuid,
    pub kind: ConversationKind,
    pub name: Option<String>,
    pub description: String,
    pub peer: Option<Peer>,
    pub has_external_guests: bool,
    /// `true` for `ext_dm` and for an external group (docs/chat.md, PR3b Shapes).
    pub is_external: bool,
    #[serde(serialize_with = "uuid_string")]
    pub created_by: Uuid,
    pub member_count: i64,
    pub last_seq: i64,
    pub last_read_seq: i64,
    /// Unread messages the caller can see: hidden replies are not counted (W2-13).
    pub unread_count: i64,
    /// The group setting "new members can see chat history" (W2-13). Always `true` for dm/ext_dm.
    pub history_visible_to_new_members: bool,
    /// The caller's cut: messages at or below it are hidden from the caller. 0 means full history.
    pub hidden_through_seq: i64,
    pub last_message_at: Option<String>,
    pub last_message: Option<MessagePreview>,
    pub created_at: String,
    pub updated_at: String,
    /// Set while the group is archived (W2-10). `None` on an active conversation.
    pub archived_at: Option<String>,
    /// The user who archived it; `None` when no user did (the system, when the last member left).
    #[serde(serialize_with = "opt_uuid_string")]
    pub archived_by: Option<Uuid>,
    /// The live call on this conversation as the viewer sees it (W3-7); `None` without one.
    pub active_call: Option<achilles_core::calls::ActiveCallSummary>,
}

/// The conversation's latest message, cut for a list row (docs/chat.md, W2-1 additions).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePreview {
    #[serde(serialize_with = "uuid_string")]
    pub id: Uuid,
    pub seq: i64,
    #[serde(serialize_with = "uuid_string")]
    pub sender_id: Uuid,
    pub sender_display_name: String,
    /// The first [`PREVIEW_BODY_CHARS`] chars of the body; `""` for an attachment-only message.
    pub body: String,
    pub attachment_count: i64,
    /// The files on the message in position order, for naming them in the list. Not serialized: the
    /// server turns them into the `attachmentPreview` text.
    #[serde(skip)]
    pub attachments: Vec<PreviewAttachment>,
    pub created_at: String,
    #[serde(serialize_with = "opt_uuid_string")]
    pub thread_root_id: Option<Uuid>,
    pub kind: MessageKind,
    /// The payload of a `system` message, so a list row can word it for the viewer; `None` otherwise.
    pub system: Option<SystemInfo>,
}

/// A file on a message, as a conversation list row names it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreviewAttachment {
    pub filename: String,
    pub content_type: String,
}

/// Length of [`MessagePreview::body`] in Unicode scalar values, not bytes or graphemes.
pub const PREVIEW_BODY_CHARS: usize = 200;

/// Cuts `body` to [`PREVIEW_BODY_CHARS`] chars without splitting a UTF-8 sequence.
#[must_use]
pub fn preview_body(body: &str) -> String {
    body.chars().take(PREVIEW_BODY_CHARS).collect()
}

/// Length of an event `preview` field in Unicode scalar values.
pub(crate) const EVENT_PREVIEW_CHARS: usize = 140;

/// Trims `body` and cuts it to [`EVENT_PREVIEW_CHARS`] chars, returning `None` when empty.
#[must_use]
pub(crate) fn event_preview(body: &str) -> Option<String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.chars().take(EVENT_PREVIEW_CHARS).collect())
    }
}

/// Hydrated attachment metadata on a message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    #[serde(serialize_with = "uuid_string")]
    pub blob_id: Uuid,
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    /// The length of a voice message in milliseconds. Absent unless the sender set it (W4-24).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i32>,
    /// One byte (0 to 255) per bar of a voice message's waveform. Absent unless the sender set it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waveform: Option<Vec<u8>>,
}

/// Hydrated reaction summary for a single emoji on a message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reaction {
    pub emoji: String,
    pub count: i64,
    #[serde(serialize_with = "uuid_vec_strings")]
    pub user_ids: Vec<Uuid>,
}

/// Reaction state returned by `PUT` / `DELETE` reaction endpoints.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReactionSet {
    pub message_id: Uuid,
    pub reactions: Vec<Reaction>,
    pub rev: i64,
}

/// A message in a conversation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    #[serde(serialize_with = "uuid_string")]
    pub id: Uuid,
    #[serde(serialize_with = "uuid_string")]
    pub conversation_id: Uuid,
    pub seq: i64,
    #[serde(serialize_with = "uuid_string")]
    pub sender_id: Uuid,
    pub kind: MessageKind,
    pub body: String,
    pub attachments: Vec<Attachment>,
    pub created_at: String,
    #[serde(serialize_with = "opt_uuid_string")]
    pub thread_root_id: Option<Uuid>,
    pub reply_count: i64,
    pub last_reply_at: Option<String>,
    pub reactions: Vec<Reaction>,
    pub pinned_at: Option<String>,
    #[serde(serialize_with = "opt_uuid_string")]
    pub pinned_by: Option<Uuid>,
    #[serde(serialize_with = "uuid_vec_strings")]
    pub mention_user_ids: Vec<Uuid>,
    /// User groups the message mentioned that resolved for the sender (W2-12).
    #[serde(serialize_with = "uuid_vec_strings")]
    pub mention_group_ids: Vec<Uuid>,
    pub has_mention_all: bool,
    pub buzzed_at: Option<String>,
    pub rev: i64,
    /// Set only when `kind` is [`MessageKind::Card`]. Hydrated from `messages.payload.view`.
    pub card: Option<CardView>,
    /// Set only when `kind` is [`MessageKind::System`]. Hydrated from the `messages.payload`.
    pub system: Option<SystemInfo>,
    /// The quoted message as this message's reader sees it (W2-17); `None` when it quotes nothing.
    /// Rendered for each reader at read time from the quoted row, never stored.
    pub quoted_message: Option<QuotedMessage>,
}

/// Whether a quoted message's attachments are all images (W2-17).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotedAttachmentKind {
    Image,
    File,
}

/// A quote summary for one reader (docs/chat.md, W2-17). When `is_available` is false every other
/// field is `None`, so a reader never learns anything about a message hidden from them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotedMessage {
    #[serde(serialize_with = "opt_uuid_string")]
    pub message_id: Option<Uuid>,
    pub is_available: bool,
    #[serde(serialize_with = "opt_uuid_string")]
    pub sender_id: Option<Uuid>,
    pub sender_display_name: Option<String>,
    pub kind: Option<MessageKind>,
    pub snippet: Option<String>,
    pub attachment_kind: Option<QuotedAttachmentKind>,
    pub attachment_count: Option<i64>,
    pub seq: Option<i64>,
    #[serde(serialize_with = "opt_uuid_string")]
    pub thread_root_id: Option<Uuid>,
    pub created_at: Option<String>,
}

impl QuotedMessage {
    /// The summary of a quote the reader cannot see.
    #[must_use]
    pub const fn unavailable() -> Self {
        Self {
            message_id: None,
            is_available: false,
            sender_id: None,
            sender_display_name: None,
            kind: None,
            snippet: None,
            attachment_kind: None,
            attachment_count: None,
            seq: None,
            thread_root_id: None,
            created_at: None,
        }
    }
}

/// Visual style of a card action button.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CardActionStyle {
    Primary,
    Default,
    Danger,
}

/// One `{ label, value }` row on a card.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CardField {
    pub label: String,
    pub value: String,
}

/// One action button on a card. `allowed_user_ids` is a UI hint; the card's handler decides.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardAction {
    pub id: String,
    pub label: String,
    pub style: CardActionStyle,
    pub value: Option<serde_json::Value>,
    pub is_disabled: bool,
    #[serde(serialize_with = "opt_uuid_vec_strings")]
    pub allowed_user_ids: Option<Vec<Uuid>>,
    #[serde(serialize_with = "uuid_vec_strings")]
    pub selected_user_ids: Vec<Uuid>,
}

/// The view of a card message. The same for every viewer (docs/chat.md, PR3b Shapes).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardView {
    pub card_type: String,
    pub title: String,
    pub text: Option<String>,
    pub status: Option<String>,
    pub fields: Vec<CardField>,
    pub actions: Vec<CardAction>,
}

/// Type of a `system` message.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SystemMessageType {
    MembersAdded,
    MemberRemoved,
    MemberLeft,
    /// An answered call ended (W3-7); `SystemInfo` carries `media_kind` and `duration_seconds`.
    CallEnded,
    /// A call ended unanswered (W3-7); `SystemInfo` carries `media_kind`.
    CallMissed,
    /// The callee declined a direct call (W3-22); `SystemInfo` carries `media_kind`, `actor_id` is the
    /// caller, as on `CallMissed`.
    CallDeclined,
}

/// Payload of a `system` message: who acted and whom it changed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub r#type: SystemMessageType,
    #[serde(serialize_with = "uuid_string")]
    pub actor_id: Uuid,
    #[serde(serialize_with = "uuid_vec_strings")]
    pub user_ids: Vec<Uuid>,
    /// `audio` or `video`, on call messages only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_kind: Option<String>,
    /// Whole seconds from answer to end, on `call_ended` only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<i64>,
}

/// One recipient's receipt state on a [`Buzz`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BuzzRecipient {
    pub user_id: Uuid,
    pub is_read: bool,
    pub acknowledged_at: Option<String>,
}

/// An Urgent/Buzz record with its recipient receipts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Buzz {
    pub id: Uuid,
    pub conversation_id: Uuid,
    pub message_id: Uuid,
    pub sender_id: Uuid,
    pub is_all: bool,
    pub created_at: String,
    pub recipients: Vec<BuzzRecipient>,
}

/// An unacknowledged buzz entry returned by `GET /v1/buzzes`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingBuzz {
    pub buzz_id: Uuid,
    pub conversation_id: Uuid,
    pub message_id: Uuid,
    pub sender_id: Uuid,
    pub preview: Option<String>,
    pub created_at: String,
}

/// Acknowledgement result returned by `PUT .../buzzes/ack`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BuzzAck {
    pub message_id: Uuid,
    pub acknowledged_at: String,
}

/// One member of a conversation's roster from a caller's perspective.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Member {
    pub user_id: Uuid,
    pub display_name: String,
    pub is_guest: bool,
    pub is_external: bool,
    pub is_active: bool,
    pub last_read_seq: i64,
    /// The member's history cut (W2-13): messages with `seq <= hidden_through_seq` are hidden from
    /// them, so read receipts on those messages leave them out. `0` for no cut.
    pub hidden_through_seq: i64,
    /// The member's role in the channel: `member` in a dm or ext_dm.
    pub role: GroupRole,
}

/// Result of updating a caller's read cursor.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReadState {
    pub conversation_id: Uuid,
    pub last_read_seq: i64,
    pub unread_count: i64,
}

/// Resolved blob reference for an attachment attached to a conversation message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AttachmentTarget {
    pub blob_id: Uuid,
    pub blob_org_id: Uuid,
}

/// Input to create a channel. `is_external` defaults to `false`.
#[derive(Clone, Debug, Default)]
pub struct CreateChannelInput {
    pub name: String,
    pub description: String,
    pub member_ids: Vec<String>,
    pub is_external: bool,
}

/// Input to send a message.
#[derive(Clone, Debug, Default)]
pub struct SendMessageInput {
    pub body: String,
    /// The attachments in request order, from `attachmentIds` or `attachments`. Parsed by the
    /// caller; an item that failed its own check has `blob_id: None` and an error already reported.
    /// The name predates the voice media fields and is kept so the protected tests still build.
    pub attachment_ids: Vec<AttachmentInput>,
    pub idempotency_key: Option<String>,
    pub thread_root_id: Option<String>,
    pub mention_user_ids: Vec<String>,
    pub has_mention_all: bool,
    /// One entry per group the client named, deduplicated, in request order. The idempotency hash
    /// covers every `group_id`, so a replay matches even after a group is deleted. The HTTP handler
    /// is the only resolver: it sets `visible` and the members from the caller's view. Any new
    /// caller must resolve visibility itself, because this struct trusts what it is given.
    pub mention_groups: Vec<ResolvedMentionGroup>,
}

/// A user group a send named, with the members the sender's view allows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedMentionGroup {
    pub group_id: Uuid,
    /// False for a group the sender cannot see or that was deleted. Such a group is plain text:
    /// it is not stored, notifies nobody, and yields no hint.
    pub visible: bool,
    /// Active non-guest members who are in the conversation, excluding the sender.
    pub member_ids: Vec<Uuid>,
    /// Active non-guest members outside the conversation, excluding the sender.
    pub outside_count: i64,
}

/// Sender-only hint for a group mention: members of the group who are not in the conversation,
/// so they were not notified. Returned with the send. It is stored with the message only so that an
/// idempotent replay returns the same hint (W2-15); no other reader sees it.
///
/// Stored as camelCase JSON, like the API. Rows written before that used snake_case keys, so the
/// aliases still read them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupMentionNotice {
    #[serde(alias = "group_id")]
    pub group_id: Uuid,
    #[serde(alias = "not_in_conversation")]
    pub not_in_conversation: i64,
}

/// A committed send and its sender-only group hints.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SendOutcome {
    pub message: Message,
    pub group_mention_notices: Vec<GroupMentionNotice>,
}

/// Outcome of `create_dm` or `create_ext_dm`: `201 Created` or `200 Existing`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConversationOutcome {
    Created(Conversation),
    Existing(Conversation),
}

/// Keyset page wrapper.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Page<T> {
    pub data: Vec<T>,
    pub next_cursor: Option<String>,
}

impl<T> Page<T> {
    /// Converts every element in the page.
    pub fn map<U>(self, f: impl FnMut(T) -> U) -> Page<U> {
        Page {
            data: self.data.into_iter().map(f).collect(),
            next_cursor: self.next_cursor,
        }
    }
}

/// Raw query parameters for listing messages.
#[derive(Clone, Debug, Default)]
pub struct MessageListParams {
    pub after_seq: Option<String>,
    pub before_seq: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<String>,
}

fn uuid_string<S: Serializer>(id: &Uuid, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.collect_str(id)
}

fn opt_uuid_string<S: Serializer>(id: &Option<Uuid>, serializer: S) -> Result<S::Ok, S::Error> {
    match id {
        Some(id) => serializer.collect_str(id),
        None => serializer.serialize_none(),
    }
}

fn uuid_vec_strings<S: Serializer>(ids: &[Uuid], serializer: S) -> Result<S::Ok, S::Error> {
    use serde::ser::SerializeSeq as _;
    let mut seq = serializer.serialize_seq(Some(ids.len()))?;
    for id in ids {
        seq.serialize_element(&id.hyphenated().to_string())?;
    }
    seq.end()
}

fn opt_uuid_vec_strings<S: Serializer>(
    ids: &Option<Vec<Uuid>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match ids {
        Some(ids) => uuid_vec_strings(ids, serializer),
        None => serializer.serialize_none(),
    }
}
