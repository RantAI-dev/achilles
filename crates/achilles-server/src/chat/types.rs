//! Wire DTOs and OpenAPI schemas for `/v1/conversations*`.

use achilles_message::{
    Attachment, Buzz, BuzzAck, BuzzRecipient, CardAction as DomainCardAction,
    CardActionStyle as DomainCardActionStyle, CardField as DomainCardField,
    CardView as DomainCardView, Conversation, ConversationKind as DomainKind, GroupMentionNotice,
    GroupRole, Member, Message, MessageKind as DomainMessageKind, MessagePreview, Page, Peer,
    PendingBuzz, QuotedAttachmentKind as DomainQuotedAttachmentKind,
    QuotedMessage as DomainQuotedMessage, Reaction, ReactionSet, ReadState,
    SystemInfo as DomainSystemInfo, SystemMessageType as DomainSystemMessageType,
};
use serde::{Deserialize, Serialize};

use super::active_call::ActiveCallSummaryResponse;

/// Conversation kind on the wire.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ConversationKind {
    Channel,
    Dm,
    ExtDm,
}

impl From<DomainKind> for ConversationKind {
    fn from(kind: DomainKind) -> Self {
        match kind {
            DomainKind::Channel => Self::Channel,
            DomainKind::Dm => Self::Dm,
            DomainKind::ExtDm => Self::ExtDm,
        }
    }
}

/// Message kind on the wire.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MessageKind {
    Text,
    System,
    Card,
}

impl From<DomainMessageKind> for MessageKind {
    fn from(kind: DomainMessageKind) -> Self {
        match kind {
            DomainMessageKind::Text => Self::Text,
            DomainMessageKind::System => Self::System,
            DomainMessageKind::Card => Self::Card,
        }
    }
}

/// The other member of a `dm` or `ext_dm` conversation.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PeerResponse {
    pub user_id: String,
    pub display_name: String,
}

impl From<Peer> for PeerResponse {
    fn from(peer: Peer) -> Self {
        Self {
            user_id: peer.user_id.to_string(),
            display_name: peer.display_name,
        }
    }
}

/// Conversation summary returned by list, get, create, and add-members endpoints.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConversationResponse {
    pub id: String,
    pub kind: ConversationKind,
    #[schema(required = true)]
    pub name: Option<String>,
    pub description: String,
    #[schema(required = true)]
    pub peer: Option<PeerResponse>,
    pub has_external_guests: bool,
    /// `true` for `ext_dm` and for an external group.
    pub is_external: bool,
    /// The creator's user id.
    pub created_by: String,
    pub member_count: i64,
    pub last_seq: i64,
    pub last_read_seq: i64,
    /// Unread messages the caller can see (hidden replies are not counted).
    pub unread_count: i64,
    /// The group setting "new members can see chat history" (W2-13). Always `true` for dm and ext_dm.
    pub history_visible_to_new_members: bool,
    /// The caller's cut when the caller cannot see the history before it; `null` for full history.
    #[schema(required = true)]
    pub hidden_through_seq: Option<i64>,
    #[schema(required = true)]
    pub last_message_at: Option<String>,
    /// The latest message cut for a list row; `null` when the conversation has no messages.
    #[schema(required = true)]
    pub last_message: Option<MessagePreviewResponse>,
    pub created_at: String,
    pub updated_at: String,
    /// Set while the group is archived (W2-10); `null` otherwise.
    #[schema(required = true)]
    pub archived_at: Option<String>,
    /// The user who archived the group; `null` when none did (the system, when the last member left).
    #[schema(required = true)]
    pub archived_by: Option<String>,
    /// Live call on this conversation as the viewer sees it; `null` without one.
    #[schema(required = true)]
    pub active_call: Option<ActiveCallSummaryResponse>,
}

/// A conversation's latest message for a list row; `body` is its first 200 characters.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MessagePreviewResponse {
    pub id: String,
    pub seq: i64,
    pub sender_id: String,
    pub sender_display_name: String,
    pub body: String,
    pub attachment_count: i64,
    /// The list's text for an attachment-only message, worded as the notifications word it ("Sent a
    /// file: plan.pdf"). `null` when the message has a body or no files.
    #[schema(required = true)]
    pub attachment_preview: Option<String>,
    pub created_at: String,
    #[schema(required = true)]
    pub thread_root_id: Option<String>,
    pub kind: MessageKind,
    /// The payload of a `system` message, so the list can word it for the viewer; `null` otherwise.
    #[schema(required = true)]
    pub system: Option<SystemInfo>,
}

/// The attachment text of a list row. Only an attachment-only message has one, and the wording is the
/// notification preview's, so the list and the notifications never disagree.
fn attachment_preview_of(p: &MessagePreview) -> Option<String> {
    if !p.body.trim().is_empty() {
        return None;
    }
    let files: Vec<(&str, &str)> = p
        .attachments
        .iter()
        .map(|a| (a.filename.as_str(), a.content_type.as_str()))
        .collect();
    achilles_message::preview::attachment_preview(&files)
}

impl From<MessagePreview> for MessagePreviewResponse {
    fn from(p: MessagePreview) -> Self {
        let attachment_preview = attachment_preview_of(&p);
        Self {
            id: p.id.to_string(),
            seq: p.seq,
            sender_id: p.sender_id.to_string(),
            sender_display_name: p.sender_display_name,
            body: p.body,
            attachment_preview,
            attachment_count: p.attachment_count,
            created_at: p.created_at,
            thread_root_id: p.thread_root_id.map(|id| id.to_string()),
            kind: MessageKind::from(p.kind),
            system: p.system.map(SystemInfo::from),
        }
    }
}

impl From<Conversation> for ConversationResponse {
    fn from(conv: Conversation) -> Self {
        Self {
            id: conv.id.to_string(),
            kind: ConversationKind::from(conv.kind),
            name: conv.name,
            description: conv.description,
            peer: conv.peer.map(PeerResponse::from),
            has_external_guests: conv.has_external_guests,
            is_external: conv.is_external,
            created_by: conv.created_by.to_string(),
            member_count: conv.member_count,
            last_seq: conv.last_seq,
            last_read_seq: conv.last_read_seq,
            unread_count: conv.unread_count,
            history_visible_to_new_members: conv.history_visible_to_new_members,
            hidden_through_seq: (conv.hidden_through_seq > 0).then_some(conv.hidden_through_seq),
            last_message_at: conv.last_message_at,
            last_message: conv.last_message.map(MessagePreviewResponse::from),
            created_at: conv.created_at,
            updated_at: conv.updated_at,
            archived_at: conv.archived_at,
            archived_by: conv.archived_by.map(|id| id.to_string()),
            active_call: conv.active_call.map(ActiveCallSummaryResponse::from),
        }
    }
}

/// Page of conversations.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConversationPageResponse {
    pub data: Vec<ConversationResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

impl From<Page<Conversation>> for ConversationPageResponse {
    fn from(page: Page<Conversation>) -> Self {
        Self {
            data: page
                .data
                .into_iter()
                .map(ConversationResponse::from)
                .collect(),
            next_cursor: page.next_cursor,
        }
    }
}

/// Request body for `POST /v1/conversations`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
#[allow(dead_code, reason = "used for OpenAPI schema generation")]
pub(crate) enum CreateConversationRequest {
    #[serde(rename_all = "camelCase")]
    Channel {
        name: String,
        description: Option<String>,
        member_ids: Option<Vec<String>>,
        is_external: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Dm { user_id: String },
    #[serde(rename_all = "camelCase")]
    ExtDm { user_id: String },
}

/// Conversation roster member.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemberResponse {
    pub user_id: String,
    pub display_name: String,
    pub is_guest: bool,
    pub is_external: bool,
    pub is_active: bool,
    /// The member's read cursor; an own message with `seq <= lastReadSeq` was read by them.
    pub last_read_seq: i64,
    /// The member's history cut: messages with `seq <= hiddenThroughSeq` are hidden from them, so
    /// read receipts on those messages leave them out. `null` when the member has no cut.
    #[schema(required = true)]
    pub hidden_through_seq: Option<i64>,
    /// The member's role in the channel; always `member` in a dm or ext_dm.
    pub role: MemberRole,
}

impl From<Member> for MemberResponse {
    fn from(member: Member) -> Self {
        Self {
            user_id: member.user_id.to_string(),
            display_name: member.display_name,
            is_guest: member.is_guest,
            is_external: member.is_external,
            is_active: member.is_active,
            last_read_seq: member.last_read_seq,
            hidden_through_seq: (member.hidden_through_seq > 0)
                .then_some(member.hidden_through_seq),
            role: MemberRole::from(member.role),
        }
    }
}

/// A member's role in a channel. Ownership moves only by transfer, leave or deactivation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum MemberRole {
    Owner,
    Admin,
    Member,
}

impl From<GroupRole> for MemberRole {
    fn from(role: GroupRole) -> Self {
        match role {
            GroupRole::Owner => Self::Owner,
            GroupRole::Admin => Self::Admin,
            GroupRole::Member => Self::Member,
        }
    }
}

/// Page of conversation roster members.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemberPageResponse {
    pub data: Vec<MemberResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

impl From<Page<Member>> for MemberPageResponse {
    fn from(page: Page<Member>) -> Self {
        Self {
            data: page.data.into_iter().map(MemberResponse::from).collect(),
            next_cursor: page.next_cursor,
        }
    }
}

/// Request body for `POST /v1/conversations/{id}/members`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AddMembersRequest {
    pub user_ids: Vec<String>,
}

/// Request body for `PATCH /v1/conversations/{id}/members/{userId}`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChangeMemberRoleRequest {
    /// `admin` or `member`. Ownership moves only through transfer-ownership or leave.
    pub role: String,
}

/// Request body for `POST /v1/conversations/{id}/transfer-ownership`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TransferOwnershipRequest {
    /// The member who becomes the owner. The caller becomes an admin.
    pub user_id: String,
}

/// Optional request body for `POST /v1/conversations/{id}/leave`. An owner names the successor here.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LeaveConversationRequest {
    /// The member who becomes the owner. Only the owner may send it.
    pub transfer_to: Option<String>,
}

/// Attachment metadata on a message.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AttachmentResponse {
    pub blob_id: String,
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    /// A voice message's length in milliseconds. Absent unless the sender set it (W4-24).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i32>,
    /// One integer from 0 to 255 per waveform bar. Absent unless the sender set it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waveform: Option<Vec<u8>>,
}

impl From<Attachment> for AttachmentResponse {
    fn from(att: Attachment) -> Self {
        Self {
            blob_id: att.blob_id.to_string(),
            filename: att.filename,
            content_type: att.content_type,
            size_bytes: att.size_bytes,
            duration_ms: att.duration_ms,
            waveform: att.waveform,
        }
    }
}

/// Emoji reaction summary on a message.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReactionResponse {
    pub emoji: String,
    pub count: i64,
    pub user_ids: Vec<String>,
}

impl From<Reaction> for ReactionResponse {
    fn from(rxn: Reaction) -> Self {
        Self {
            emoji: rxn.emoji,
            count: rxn.count,
            user_ids: rxn.user_ids.into_iter().map(|id| id.to_string()).collect(),
        }
    }
}

/// Reaction set returned by `PUT` and `DELETE` reaction endpoints.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReactionSetResponse {
    pub message_id: String,
    pub reactions: Vec<ReactionResponse>,
    pub rev: i64,
}

impl From<ReactionSet> for ReactionSetResponse {
    fn from(set: ReactionSet) -> Self {
        Self {
            message_id: set.message_id.to_string(),
            reactions: set
                .reactions
                .into_iter()
                .map(ReactionResponse::from)
                .collect(),
            rev: set.rev,
        }
    }
}

/// Chat message returned by send, single fetch, history, reply, and pin endpoints.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MessageResponse {
    pub id: String,
    pub conversation_id: String,
    pub seq: i64,
    pub sender_id: String,
    pub kind: MessageKind,
    pub body: String,
    pub attachments: Vec<AttachmentResponse>,
    pub created_at: String,
    #[schema(required = true)]
    pub thread_root_id: Option<String>,
    pub reply_count: i64,
    #[schema(required = true)]
    pub last_reply_at: Option<String>,
    pub reactions: Vec<ReactionResponse>,
    #[schema(required = true)]
    pub pinned_at: Option<String>,
    #[schema(required = true)]
    pub pinned_by: Option<String>,
    pub mention_user_ids: Vec<String>,
    /// User groups the message mentioned that resolved for the sender (W2-12).
    pub mention_group_ids: Vec<String>,
    pub has_mention_all: bool,
    #[schema(required = true)]
    pub buzzed_at: Option<String>,
    pub rev: i64,
    /// Set only when `kind` is `card`.
    #[schema(required = true)]
    pub card: Option<CardView>,
    /// Set only when `kind` is `system`.
    #[schema(required = true)]
    pub system: Option<SystemInfo>,
    /// The quoted message as the reader sees it (W2-17); `null` when the message quotes nothing.
    #[schema(required = true)]
    pub quoted_message: Option<QuotedMessageResponse>,
    /// Set only on a send response (the first send or its replay, W2-15), and only when a mentioned
    /// group has members outside the conversation. A list omits it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub group_mention_notices: Vec<GroupMentionNoticeResponse>,
}

impl From<Message> for MessageResponse {
    fn from(msg: Message) -> Self {
        Self {
            id: msg.id.to_string(),
            conversation_id: msg.conversation_id.to_string(),
            seq: msg.seq,
            sender_id: msg.sender_id.to_string(),
            kind: MessageKind::from(msg.kind),
            body: msg.body,
            attachments: msg
                .attachments
                .into_iter()
                .map(AttachmentResponse::from)
                .collect(),
            created_at: msg.created_at,
            thread_root_id: msg.thread_root_id.map(|id| id.to_string()),
            reply_count: msg.reply_count,
            last_reply_at: msg.last_reply_at,
            reactions: msg
                .reactions
                .into_iter()
                .map(ReactionResponse::from)
                .collect(),
            pinned_at: msg.pinned_at,
            pinned_by: msg.pinned_by.map(|id| id.to_string()),
            mention_user_ids: msg
                .mention_user_ids
                .into_iter()
                .map(|id| id.to_string())
                .collect(),
            mention_group_ids: msg
                .mention_group_ids
                .into_iter()
                .map(|id| id.to_string())
                .collect(),
            has_mention_all: msg.has_mention_all,
            buzzed_at: msg.buzzed_at,
            rev: msg.rev,
            card: msg.card.map(CardView::from),
            system: msg.system.map(SystemInfo::from),
            quoted_message: msg.quoted_message.map(QuotedMessageResponse::from),
            group_mention_notices: Vec::new(),
        }
    }
}

/// Whether a quoted message's attachments are all images (W2-17).
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum QuotedAttachmentKind {
    Image,
    File,
}

impl From<DomainQuotedAttachmentKind> for QuotedAttachmentKind {
    fn from(kind: DomainQuotedAttachmentKind) -> Self {
        match kind {
            DomainQuotedAttachmentKind::Image => Self::Image,
            DomainQuotedAttachmentKind::File => Self::File,
        }
    }
}

/// A quote summary rendered for one reader (W2-17). When `isAvailable` is false every other field
/// is `null`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QuotedMessageResponse {
    #[schema(required = true)]
    pub message_id: Option<String>,
    pub is_available: bool,
    #[schema(required = true)]
    pub sender_id: Option<String>,
    #[schema(required = true)]
    pub sender_display_name: Option<String>,
    /// `text` or `card`; a system message cannot be quoted.
    #[schema(required = true)]
    pub kind: Option<MessageKind>,
    /// The trimmed body cut to 140 characters, or the attachment-only wording.
    #[schema(required = true)]
    pub snippet: Option<String>,
    #[schema(required = true)]
    pub attachment_kind: Option<QuotedAttachmentKind>,
    #[schema(required = true)]
    pub attachment_count: Option<i64>,
    #[schema(required = true)]
    pub seq: Option<i64>,
    #[schema(required = true)]
    pub thread_root_id: Option<String>,
    #[schema(required = true)]
    pub created_at: Option<String>,
}

impl From<DomainQuotedMessage> for QuotedMessageResponse {
    fn from(q: DomainQuotedMessage) -> Self {
        Self {
            message_id: q.message_id.map(|id| id.to_string()),
            is_available: q.is_available,
            sender_id: q.sender_id.map(|id| id.to_string()),
            sender_display_name: q.sender_display_name,
            kind: q.kind.map(MessageKind::from),
            snippet: q.snippet,
            attachment_kind: q.attachment_kind.map(QuotedAttachmentKind::from),
            attachment_count: q.attachment_count,
            seq: q.seq,
            thread_root_id: q.thread_root_id.map(|id| id.to_string()),
            created_at: q.created_at,
        }
    }
}

/// Card style on the wire.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CardActionStyle {
    Primary,
    Default,
    Danger,
}

impl From<DomainCardActionStyle> for CardActionStyle {
    fn from(style: DomainCardActionStyle) -> Self {
        match style {
            DomainCardActionStyle::Primary => Self::Primary,
            DomainCardActionStyle::Default => Self::Default,
            DomainCardActionStyle::Danger => Self::Danger,
        }
    }
}

/// Card view: the same for every viewer (docs/chat.md, PR3b Shapes).
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CardView {
    pub card_type: String,
    pub title: String,
    #[schema(required = true)]
    pub text: Option<String>,
    #[schema(required = true)]
    pub status: Option<String>,
    pub fields: Vec<CardField>,
    pub actions: Vec<CardAction>,
}

impl From<DomainCardView> for CardView {
    fn from(view: DomainCardView) -> Self {
        Self {
            card_type: view.card_type,
            title: view.title,
            text: view.text,
            status: view.status,
            fields: view.fields.into_iter().map(CardField::from).collect(),
            actions: view.actions.into_iter().map(CardAction::from).collect(),
        }
    }
}

/// One `{ label, value }` row on a card.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CardField {
    pub label: String,
    pub value: String,
}

impl From<DomainCardField> for CardField {
    fn from(field: DomainCardField) -> Self {
        Self {
            label: field.label,
            value: field.value,
        }
    }
}

/// One action button on a card.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CardAction {
    pub id: String,
    pub label: String,
    pub style: CardActionStyle,
    #[schema(value_type = Option<Object>, required = true)]
    pub value: Option<serde_json::Value>,
    pub is_disabled: bool,
    /// `null` means anyone may try. A list is a UI hint; the card's handler decides.
    #[schema(required = true)]
    pub allowed_user_ids: Option<Vec<String>>,
    /// At most 50 users, so the UI can mark "your choice".
    pub selected_user_ids: Vec<String>,
}

impl From<DomainCardAction> for CardAction {
    fn from(action: DomainCardAction) -> Self {
        Self {
            id: action.id,
            label: action.label,
            style: CardActionStyle::from(action.style),
            value: action.value,
            is_disabled: action.is_disabled,
            allowed_user_ids: action
                .allowed_user_ids
                .map(|ids| ids.into_iter().map(|id| id.to_string()).collect()),
            selected_user_ids: action
                .selected_user_ids
                .into_iter()
                .map(|id| id.to_string())
                .collect(),
        }
    }
}

/// Type of a `system` message on the wire.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SystemMessageType {
    MembersAdded,
    MemberRemoved,
    MemberLeft,
    CallEnded,
    CallMissed,
    CallDeclined,
}

impl From<DomainSystemMessageType> for SystemMessageType {
    fn from(kind: DomainSystemMessageType) -> Self {
        match kind {
            DomainSystemMessageType::MembersAdded => Self::MembersAdded,
            DomainSystemMessageType::MemberRemoved => Self::MemberRemoved,
            DomainSystemMessageType::MemberLeft => Self::MemberLeft,
            DomainSystemMessageType::CallEnded => Self::CallEnded,
            DomainSystemMessageType::CallMissed => Self::CallMissed,
            DomainSystemMessageType::CallDeclined => Self::CallDeclined,
        }
    }
}

/// Payload of a `system` message.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SystemInfo {
    #[serde(rename = "type")]
    pub kind: SystemMessageType,
    pub actor_id: String,
    pub user_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<i64>,
}

impl From<DomainSystemInfo> for SystemInfo {
    fn from(info: DomainSystemInfo) -> Self {
        Self {
            kind: SystemMessageType::from(info.r#type),
            actor_id: info.actor_id.to_string(),
            user_ids: info.user_ids.into_iter().map(|id| id.to_string()).collect(),
            media_kind: info.media_kind,
            duration_seconds: info.duration_seconds,
        }
    }
}

/// Page of messages.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MessagePageResponse {
    pub data: Vec<MessageResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

impl From<Page<Message>> for MessagePageResponse {
    fn from(page: Page<Message>) -> Self {
        Self {
            data: page.data.into_iter().map(MessageResponse::from).collect(),
            next_cursor: page.next_cursor,
        }
    }
}

/// A sender-only hint on the send response: `notInConversation` members of a mentioned group are
/// not in the conversation, so they were not notified. A replay returns the first send's hints (W2-15).
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GroupMentionNoticeResponse {
    pub group_id: String,
    pub not_in_conversation: i64,
}

impl From<GroupMentionNotice> for GroupMentionNoticeResponse {
    fn from(notice: GroupMentionNotice) -> Self {
        Self {
            group_id: notice.group_id.to_string(),
            not_in_conversation: notice.not_in_conversation,
        }
    }
}

/// One attachment of a send (W4-24). `durationMs` and `waveform` are for a voice message, and the
/// blob must be audio.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code, reason = "used for OpenAPI schema generation")]
pub(crate) struct SendAttachmentRequest {
    pub blob_id: String,
    /// The length in milliseconds, an integer from 1 to 86400000.
    #[schema(minimum = 1, maximum = 86400000)]
    pub duration_ms: Option<i32>,
    /// One integer from 0 to 255 per bar: 1 to 256 bars.
    #[schema(min_items = 1, max_items = 256)]
    pub waveform: Option<Vec<u8>>,
}

/// Request body for `POST /v1/conversations/{id}/messages`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code, reason = "used for OpenAPI schema generation")]
pub(crate) struct SendMessageRequest {
    pub body: String,
    /// Up to 10 ready blob ids. Not sent together with `attachments`.
    pub attachment_ids: Option<Vec<String>>,
    /// Up to 10 ready blobs, each with optional voice-message media (W4-24). Not sent together with
    /// `attachmentIds`.
    pub attachments: Option<Vec<SendAttachmentRequest>>,
    pub thread_root_id: Option<String>,
    pub mention_user_ids: Option<Vec<String>>,
    /// Up to 10 user group ids. A group the sender cannot see, or a deleted one, is plain text.
    pub mention_group_ids: Option<Vec<String>>,
    pub has_mention_all: Option<bool>,
    /// The message this one quotes (W2-17): a message the sender can see, in the same conversation
    /// and the same thread scope. `null` counts as absent.
    pub reply_to_message_id: Option<String>,
}

/// Request body for `POST /v1/conversations/{id}/messages/{messageId}/buzzes`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code, reason = "used for OpenAPI schema generation")]
pub(crate) struct BuzzRequest {
    pub recipient_ids: Option<Vec<String>>,
    pub is_all: Option<bool>,
}

/// One recipient's receipt state on a buzz.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BuzzRecipientResponse {
    pub user_id: String,
    pub is_read: bool,
    #[schema(required = true)]
    pub acknowledged_at: Option<String>,
}

impl From<BuzzRecipient> for BuzzRecipientResponse {
    fn from(r: BuzzRecipient) -> Self {
        Self {
            user_id: r.user_id.to_string(),
            is_read: r.is_read,
            acknowledged_at: r.acknowledged_at,
        }
    }
}

/// Urgent/Buzz record with its recipient receipts.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BuzzResponse {
    pub id: String,
    pub conversation_id: String,
    pub message_id: String,
    pub sender_id: String,
    pub is_all: bool,
    pub created_at: String,
    pub recipients: Vec<BuzzRecipientResponse>,
}

impl From<Buzz> for BuzzResponse {
    fn from(b: Buzz) -> Self {
        Self {
            id: b.id.to_string(),
            conversation_id: b.conversation_id.to_string(),
            message_id: b.message_id.to_string(),
            sender_id: b.sender_id.to_string(),
            is_all: b.is_all,
            created_at: b.created_at,
            recipients: b
                .recipients
                .into_iter()
                .map(BuzzRecipientResponse::from)
                .collect(),
        }
    }
}

/// Page of buzzes for a message.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BuzzPageResponse {
    pub data: Vec<BuzzResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

impl From<Page<Buzz>> for BuzzPageResponse {
    fn from(page: Page<Buzz>) -> Self {
        Self {
            data: page.data.into_iter().map(BuzzResponse::from).collect(),
            next_cursor: page.next_cursor,
        }
    }
}

/// Pending unacknowledged buzz returned by `GET /v1/buzzes`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingBuzzResponse {
    pub buzz_id: String,
    pub conversation_id: String,
    pub message_id: String,
    pub sender_id: String,
    #[schema(required = true)]
    pub preview: Option<String>,
    pub created_at: String,
}

impl From<PendingBuzz> for PendingBuzzResponse {
    fn from(p: PendingBuzz) -> Self {
        Self {
            buzz_id: p.buzz_id.to_string(),
            conversation_id: p.conversation_id.to_string(),
            message_id: p.message_id.to_string(),
            sender_id: p.sender_id.to_string(),
            preview: p.preview,
            created_at: p.created_at,
        }
    }
}

/// Page of pending unacknowledged buzzes.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingBuzzPageResponse {
    pub data: Vec<PendingBuzzResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

impl From<Page<PendingBuzz>> for PendingBuzzPageResponse {
    fn from(page: Page<PendingBuzz>) -> Self {
        Self {
            data: page
                .data
                .into_iter()
                .map(PendingBuzzResponse::from)
                .collect(),
            next_cursor: page.next_cursor,
        }
    }
}

/// Response body for `PUT /v1/conversations/{id}/messages/{messageId}/buzzes/ack`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BuzzAckResponse {
    pub message_id: String,
    pub acknowledged_at: String,
}

impl From<BuzzAck> for BuzzAckResponse {
    fn from(ack: BuzzAck) -> Self {
        Self {
            message_id: ack.message_id.to_string(),
            acknowledged_at: ack.acknowledged_at,
        }
    }
}

/// Request body for `PUT /v1/conversations/{id}/read`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code, reason = "used for OpenAPI schema generation")]
pub(crate) struct MarkReadRequest {
    pub last_read_seq: i64,
}

/// Response body for `PUT /v1/conversations/{id}/read`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MarkReadResponse {
    pub conversation_id: String,
    pub last_read_seq: i64,
    pub unread_count: i64,
}

impl From<ReadState> for MarkReadResponse {
    fn from(state: ReadState) -> Self {
        Self {
            conversation_id: state.conversation_id.to_string(),
            last_read_seq: state.last_read_seq,
            unread_count: state.unread_count,
        }
    }
}
