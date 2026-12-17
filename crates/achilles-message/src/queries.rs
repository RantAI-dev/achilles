//! SQL query helpers for conversations, rosters, messages, attachments, and contacts.

use std::collections::HashMap;

use achilles_auth::OrgRole;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::cursor::{ConversationCursor, MemberCursor};
use crate::cursor_w2::PinCursor;
use crate::error::MessageError;
use crate::reactions::MAX_LISTED_REACTORS;
use crate::role_queries::parse_role_column;
use crate::types::{
    Attachment, CardView, Conversation, ConversationKind, Member, Message, MessageKind,
    MessagePreview, Peer, PreviewAttachment, Reaction, SystemInfo,
};

/// Shared `SELECT` projection for reading [`Conversation`] rows from a viewer's perspective. An
/// `ext_dm` keeps `hasExternalGuests` `false` even when a member is a guest (docs/chat.md).
macro_rules! select_conversation_sql {
    () => {
        "SELECT c.id, \
                c.kind, \
                c.name, \
                c.description, \
                pm.user_id AS peer_user_id, \
                pu.display_name AS peer_display_name, \
                ( \
                    c.kind <> 'ext_dm' \
                    AND EXISTS ( \
                        SELECT 1 \
                        FROM conversation_members gm \
                        JOIN org_members gom ON gom.org_id = gm.org_id AND gom.user_id = gm.user_id \
                        WHERE gm.conversation_id = c.id AND gom.role = 'guest' \
                    ) \
                    OR ( \
                        c.is_external \
                        AND EXISTS ( \
                            SELECT 1 \
                            FROM conversation_members xm \
                            WHERE xm.conversation_id = c.id AND xm.org_id <> c.org_id \
                        ) \
                    ) \
                ) AS has_external_guests, \
                (c.kind = 'ext_dm' OR c.is_external) AS is_external, \
                c.created_by, \
                ( \
                    SELECT COUNT(*)::bigint \
                    FROM conversation_members cm_cnt \
                    WHERE cm_cnt.conversation_id = c.id \
                ) AS member_count, \
                COALESCE(ccc.last_seq, 0) AS last_seq, \
                me.last_read_seq, \
                me.hidden_through_seq, \
                c.history_visible_to_new_members, \
                ( \
                    CASE WHEN me.hidden_through_seq = 0 THEN 0::bigint \
                    ELSE ( \
                        SELECT COUNT(*)::bigint \
                        FROM messages hm \
                        WHERE hm.conversation_id = c.id \
                          AND hm.seq > me.last_read_seq \
                          AND hm.seq <= COALESCE(ccc.last_seq, 0) \
                          AND hm.thread_seq <= me.hidden_through_seq \
                          AND hm.thread_root_id IS NOT NULL \
                    ) END \
                ) AS hidden_unread, \
                to_char(c.last_message_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS last_message_at, \
                to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
                to_char(c.archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                c.archived_by, \
                lm.id AS lm_id, \
                lm.seq AS lm_seq, \
                lm.sender_id AS lm_sender_id, \
                lmu.display_name AS lm_sender_display_name, \
                left(lm.body, 200) AS lm_body, \
                ( \
                    SELECT COUNT(*)::bigint \
                    FROM message_attachments lma \
                    WHERE lma.message_id = lm.id \
                ) AS lm_attachment_count, \
                ( \
                    SELECT COALESCE(array_agg(lmb.filename ORDER BY lma.position), ARRAY[]::text[]) \
                    FROM message_attachments lma \
                    JOIN blobs lmb ON lmb.id = lma.blob_id \
                    WHERE lma.message_id = lm.id \
                ) AS lm_attachment_filenames, \
                ( \
                    SELECT COALESCE(array_agg(lmb.content_type ORDER BY lma.position), ARRAY[]::text[]) \
                    FROM message_attachments lma \
                    JOIN blobs lmb ON lmb.id = lma.blob_id \
                    WHERE lma.message_id = lm.id \
                ) AS lm_attachment_content_types, \
                to_char(lm.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS lm_created_at, \
                lm.thread_root_id AS lm_thread_root_id, \
                lm.kind AS lm_kind, \
                lm.payload AS lm_payload, \
                to_char(c.last_message_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS cursor_lma, \
                to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS cursor_ca \
         FROM conversations c \
         JOIN conversation_members me \
           ON me.conversation_id = c.id \
          AND me.org_id = $1 \
          AND me.user_id = $2 \
         LEFT JOIN chat_channel_counters ccc ON ccc.conversation_id = c.id \
         LEFT JOIN conversation_members pm \
           ON c.kind IN ('dm', 'ext_dm') \
          AND pm.conversation_id = c.id \
          AND (pm.org_id, pm.user_id) <> ($1, $2) \
         LEFT JOIN users pu ON pu.id = pm.user_id \
         LEFT JOIN LATERAL ( \
             SELECT m.* \
             FROM messages m \
             WHERE m.conversation_id = c.id \
               AND m.seq <= ccc.last_seq \
               AND m.seq > me.hidden_through_seq \
               AND m.thread_seq > me.hidden_through_seq \
             ORDER BY m.seq DESC \
             LIMIT 1 \
         ) lm ON true \
         LEFT JOIN users lmu ON lmu.id = lm.sender_id "
    };
}

pub(crate) struct ConversationRow {
    pub conversation: Conversation,
    pub cursor_lma: Option<String>,
    pub cursor_ca: String,
}

fn parse_conversation_row(row: &sqlx::postgres::PgRow) -> Result<ConversationRow, MessageError> {
    let kind_raw: String = row.try_get("kind")?;
    let kind = ConversationKind::parse(&kind_raw)
        .ok_or_else(|| MessageError::Internal(format!("unknown conversation kind: {kind_raw}")))?;
    let peer_user_id: Option<Uuid> = row.try_get("peer_user_id")?;
    let peer_display_name: Option<String> = row.try_get("peer_display_name")?;
    let peer = match (peer_user_id, peer_display_name) {
        (Some(user_id), Some(display_name)) => Some(Peer {
            user_id,
            display_name,
        }),
        _ => None,
    };
    let last_seq: i64 = row.try_get("last_seq")?;
    let last_read_seq: i64 = row.try_get("last_read_seq")?;
    let hidden_through_seq: i64 = row.try_get("hidden_through_seq")?;
    let hidden_unread: i64 = row.try_get("hidden_unread")?;

    Ok(ConversationRow {
        conversation: Conversation {
            id: row.try_get("id")?,
            kind,
            name: row.try_get("name")?,
            description: row.try_get("description")?,
            peer,
            has_external_guests: row.try_get("has_external_guests")?,
            is_external: row.try_get("is_external")?,
            created_by: row.try_get("created_by")?,
            member_count: row.try_get("member_count")?,
            last_seq,
            last_read_seq,
            unread_count: (last_seq - last_read_seq - hidden_unread).max(0),
            history_visible_to_new_members: row.try_get("history_visible_to_new_members")?,
            hidden_through_seq,
            last_message_at: row.try_get("last_message_at")?,
            last_message: parse_preview(row)?,
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
            archived_at: row.try_get("archived_at")?,
            archived_by: row.try_get("archived_by")?,
            active_call: None,
        },
        cursor_lma: row.try_get("cursor_lma")?,
        cursor_ca: row.try_get("cursor_ca")?,
    })
}

/// `left(body, 200)` in PostgreSQL counts characters, matching [`crate::types::preview_body`].
fn parse_preview(row: &sqlx::postgres::PgRow) -> Result<Option<MessagePreview>, MessageError> {
    let Some(id) = row.try_get::<Option<Uuid>, _>("lm_id")? else {
        return Ok(None);
    };
    let kind_raw: String = row.try_get("lm_kind")?;
    let kind = MessageKind::parse(&kind_raw)
        .ok_or_else(|| MessageError::Internal(format!("unknown message kind: {kind_raw}")))?;
    // Only a system message carries a payload the list needs; a card payload stays on its own read.
    let system = match kind {
        MessageKind::System => {
            let payload: Option<serde_json::Value> = row.try_get("lm_payload")?;
            parse_payload(kind, payload.as_ref())?.1
        }
        MessageKind::Text | MessageKind::Card => None,
    };
    let filenames: Vec<String> = row.try_get("lm_attachment_filenames")?;
    let content_types: Vec<String> = row.try_get("lm_attachment_content_types")?;
    let attachments = filenames
        .into_iter()
        .zip(content_types)
        .map(|(filename, content_type)| PreviewAttachment {
            filename,
            content_type,
        })
        .collect();
    Ok(Some(MessagePreview {
        id,
        seq: row.try_get("lm_seq")?,
        sender_id: row.try_get("lm_sender_id")?,
        sender_display_name: row.try_get("lm_sender_display_name")?,
        body: row.try_get("lm_body")?,
        attachment_count: row.try_get("lm_attachment_count")?,
        attachments,
        created_at: row.try_get("lm_created_at")?,
        thread_root_id: row.try_get("lm_thread_root_id")?,
        kind,
        system,
    }))
}

pub(crate) async fn fetch_conversation<'e, E>(
    executor: E,
    conversation_id: Uuid,
    viewer_org_id: Uuid,
    viewer_user_id: Uuid,
) -> Result<Option<Conversation>, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let maybe_row = sqlx::query(concat!(select_conversation_sql!(), "WHERE c.id = $3"))
        .bind(viewer_org_id)
        .bind(viewer_user_id)
        .bind(conversation_id)
        .fetch_optional(executor)
        .await?;

    maybe_row
        .map(|row| parse_conversation_row(&row).map(|parsed| parsed.conversation))
        .transpose()
}

pub(crate) async fn list_conversations_page<'e, E>(
    executor: E,
    viewer_org_id: Uuid,
    viewer_user_id: Uuid,
    allowed_ids: &[Uuid],
    cursor: Option<&ConversationCursor>,
    fetch_limit: i64,
) -> Result<Vec<ConversationRow>, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let has_cursor = cursor.is_some();
    let cursor_lma = cursor.and_then(|c| c.lma.as_deref());
    let cursor_ca = cursor.map(|c| c.ca.as_str());
    let cursor_id = cursor.map(|c| c.id);

    let rows = sqlx::query(concat!(
        select_conversation_sql!(),
        "WHERE c.id = ANY($3) \
           AND ( \
               $4 = false \
               OR ( \
                   $5::timestamptz IS NOT NULL AND ( \
                       c.last_message_at IS NULL \
                       OR (c.last_message_at, c.created_at, c.id) < ($5::timestamptz, $6::timestamptz, $7::uuid) \
                   ) \
               ) \
               OR ( \
                   $5::timestamptz IS NULL AND ( \
                       c.last_message_at IS NULL \
                       AND (c.created_at, c.id) < ($6::timestamptz, $7::uuid) \
                   ) \
               ) \
           ) \
         ORDER BY c.last_message_at DESC NULLS LAST, c.created_at DESC, c.id DESC \
         LIMIT $8"
    ))
    .bind(viewer_org_id)
    .bind(viewer_user_id)
    .bind(allowed_ids)
    .bind(has_cursor)
    .bind(cursor_lma)
    .bind(cursor_ca)
    .bind(cursor_id)
    .bind(fetch_limit)
    .fetch_all(executor)
    .await?;

    rows.iter().map(parse_conversation_row).collect()
}

pub(crate) struct MemberRow {
    pub member: Member,
    pub sort_name: String,
}

/// One page of a roster in display-name order. `only_user` narrows the page to one member.
pub(crate) async fn list_members_page<'e, E>(
    executor: E,
    conversation_id: Uuid,
    caller_org_id: Uuid,
    cursor: Option<&MemberCursor>,
    fetch_limit: i64,
    only_user: Option<Uuid>,
) -> Result<Vec<MemberRow>, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let cursor_name = cursor.map(|c| c.name.as_str());
    let cursor_uid = cursor.map(|c| c.uid);

    let rows = sqlx::query(
        "SELECT cm.user_id, \
                u.display_name, \
                lower(u.display_name) AS sort_name, \
                (om.role = 'guest') AS is_guest, \
                (cm.org_id <> $2) AS is_external, \
                (om.deactivated_at IS NULL AND u.status = 'active') AS is_active, \
                cm.last_read_seq, \
                cm.hidden_through_seq, \
                cm.role \
         FROM conversation_members cm \
         JOIN org_members om ON om.org_id = cm.org_id AND om.user_id = cm.user_id \
         JOIN users u ON u.id = cm.user_id \
         WHERE cm.conversation_id = $1 \
           AND ($3::text IS NULL OR (lower(u.display_name), cm.user_id) > ($3, $4)) \
           AND ($6::uuid IS NULL OR cm.user_id = $6) \
         ORDER BY lower(u.display_name) ASC, cm.user_id ASC \
         LIMIT $5",
    )
    .bind(conversation_id)
    .bind(caller_org_id)
    .bind(cursor_name)
    .bind(cursor_uid)
    .bind(fetch_limit)
    .bind(only_user)
    .fetch_all(executor)
    .await?;

    rows.into_iter()
        .map(|row| {
            Ok(MemberRow {
                member: Member {
                    user_id: row.try_get("user_id")?,
                    display_name: row.try_get("display_name")?,
                    is_guest: row.try_get("is_guest")?,
                    is_external: row.try_get("is_external")?,
                    is_active: row.try_get("is_active")?,
                    last_read_seq: row.try_get("last_read_seq")?,
                    hidden_through_seq: row.try_get("hidden_through_seq")?,
                    role: parse_role_column(&row)?,
                },
                sort_name: row.try_get("sort_name")?,
            })
        })
        .collect()
}

pub(crate) async fn active_org_members_map<'e, E>(
    executor: E,
    org_id: Uuid,
    user_ids: &[Uuid],
) -> Result<HashMap<Uuid, OrgRole>, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    if user_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query_as::<_, (Uuid, String)>(
        "SELECT om.user_id, om.role \
         FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         WHERE om.org_id = $1 \
           AND om.user_id = ANY($2) \
           AND om.deactivated_at IS NULL \
           AND u.status = 'active'",
    )
    .bind(org_id)
    .bind(user_ids)
    .fetch_all(executor)
    .await?;

    let mut out = HashMap::with_capacity(rows.len());
    for (uid, role_raw) in rows {
        let role = role_raw
            .parse::<OrgRole>()
            .map_err(|_| MessageError::Internal(format!("unknown org role: {role_raw}")))?;
        out.insert(uid, role);
    }
    Ok(out)
}

pub(crate) async fn find_active_org_member<'e, E>(
    executor: E,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<Option<OrgRole>, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let role = sqlx::query_scalar::<_, String>(
        "SELECT om.role \
         FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         WHERE om.org_id = $1 \
           AND om.user_id = $2 \
           AND om.deactivated_at IS NULL \
           AND u.status = 'active'",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(executor)
    .await?;

    role.map(|r| {
        r.parse::<OrgRole>()
            .map_err(|_| MessageError::Internal(format!("unknown org role: {r}")))
    })
    .transpose()
}

pub(crate) async fn shares_conversation<'e, E>(
    executor: E,
    conversation_ids: &[Uuid],
    org_id: Uuid,
    target_user_id: Uuid,
) -> Result<bool, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    if conversation_ids.is_empty() {
        return Ok(false);
    }
    let found = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS ( \
             SELECT 1 FROM conversation_members \
             WHERE conversation_id = ANY($1) AND org_id = $2 AND user_id = $3 \
         )",
    )
    .bind(conversation_ids)
    .bind(org_id)
    .bind(target_user_id)
    .fetch_one(executor)
    .await?;
    Ok(found)
}

/// The caller's accepted external contact's orgs for `target_user_id`, lowest org id first, with
/// both memberships active and non-guest at read time. The unique index on contact_connections
/// allows one row per pair today; the order keeps the pick stable if that ever changes: `route 2`
/// and `route 7` take the first, and
/// `gate_conversation` applies route 7's third-org rule by keeping only orgs that already hold a
/// roster row in that conversation.
pub(crate) async fn find_accepted_ext_contact_orgs<'e, E>(
    executor: E,
    caller_org_id: Uuid,
    caller_user_id: Uuid,
    target_user_id: Uuid,
    gate_conversation: Option<Uuid>,
) -> Result<Vec<Uuid>, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let rows = sqlx::query_scalar::<_, Uuid>(
        "SELECT c1.contact_org_id \
         FROM contact_connections c1 \
         JOIN contact_connections c2 \
           ON c2.org_id = c1.contact_org_id \
          AND c2.user_id = c1.contact_user_id \
          AND c2.contact_user_id = c1.user_id \
          AND c2.contact_org_id = c1.org_id \
          AND c2.status = 'accepted' \
         JOIN org_members om1 ON om1.org_id = c1.org_id AND om1.user_id = c1.user_id \
         JOIN users u1 ON u1.id = om1.user_id \
         JOIN org_members om2 ON om2.org_id = c2.org_id AND om2.user_id = c2.user_id \
         JOIN users u2 ON u2.id = om2.user_id \
         WHERE c1.org_id = $1 \
           AND c1.user_id = $2 \
           AND c1.contact_user_id = $3 \
           AND c1.status = 'accepted' \
           AND c1.contact_org_id IS NOT NULL \
           AND ($4::uuid IS NULL OR EXISTS ( \
                SELECT 1 FROM conversation_members cm \
                WHERE cm.conversation_id = $4 AND cm.org_id = c1.contact_org_id)) \
           AND om1.deactivated_at IS NULL AND u1.status = 'active' AND om1.role <> 'guest' \
           AND om2.deactivated_at IS NULL AND u2.status = 'active' AND om2.role <> 'guest' \
         ORDER BY c1.contact_org_id",
    )
    .bind(caller_org_id)
    .bind(caller_user_id)
    .bind(target_user_id)
    .bind(gate_conversation)
    .fetch_all(executor)
    .await?;

    Ok(rows)
}

/// The database-side card payload limit: `ck_messages_payload_size` measures
/// `octet_length(payload::text)` on the stored jsonb, which puts a space after every `,` and `:`,
/// so it is longer than the compact JSON `check_payload_size` measures. Runs inside the
/// transaction, before the insert or update, so a breach is `Internal` and writes nothing.
pub(crate) async fn check_payload_database_limit<'e, E>(
    executor: E,
    payload: &serde_json::Value,
) -> Result<(), MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let octets = sqlx::query_scalar::<_, i64>("SELECT octet_length($1::jsonb::text)::bigint")
        .bind(payload)
        .fetch_one(executor)
        .await?;
    let limit = i64::try_from(crate::cards::MAX_CARD_PAYLOAD_BYTES).unwrap_or(i64::MAX);
    if octets > limit {
        return Err(MessageError::Internal(format!(
            "card payload is over {limit} bytes in its database text form"
        )));
    }
    Ok(())
}

pub(crate) async fn is_ext_dm_send_allowed(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    caller_org_id: Uuid,
    caller_user_id: Uuid,
) -> Result<bool, MessageError> {
    let peer = sqlx::query_as::<_, (Uuid, Uuid)>(
        "SELECT org_id, user_id \
         FROM conversation_members \
         WHERE conversation_id = $1 AND (org_id, user_id) <> ($2, $3) \
         LIMIT 1",
    )
    .bind(conversation_id)
    .bind(caller_org_id)
    .bind(caller_user_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some((peer_org_id, peer_user_id)) = peer else {
        return Ok(false);
    };

    let allowed = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS ( \
             SELECT 1 \
             FROM contact_connections c1 \
             JOIN contact_connections c2 \
               ON c2.org_id = c1.contact_org_id \
              AND c2.user_id = c1.contact_user_id \
              AND c2.contact_user_id = c1.user_id \
              AND c2.contact_org_id = c1.org_id \
              AND c2.status = 'accepted' \
             JOIN org_members om1 ON om1.org_id = c1.org_id AND om1.user_id = c1.user_id \
             JOIN users u1 ON u1.id = om1.user_id \
             JOIN org_members om2 ON om2.org_id = c2.org_id AND om2.user_id = c2.user_id \
             JOIN users u2 ON u2.id = om2.user_id \
             WHERE c1.org_id = $1 \
               AND c1.user_id = $2 \
               AND c1.contact_org_id = $3 \
               AND c1.contact_user_id = $4 \
               AND c1.status = 'accepted' \
               AND om1.deactivated_at IS NULL AND u1.status = 'active' AND om1.role <> 'guest' \
               AND om2.deactivated_at IS NULL AND u2.status = 'active' AND om2.role <> 'guest' \
         )",
    )
    .bind(caller_org_id)
    .bind(caller_user_id)
    .bind(peer_org_id)
    .bind(peer_user_id)
    .fetch_one(&mut *conn)
    .await?;

    Ok(allowed)
}

/// Active roster members who also hold a direct `member` tuple in their own org.
/// Guests never match a userset tuple; `subject_relation IS NULL` enforces direct membership.
pub(crate) async fn active_direct_members(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<Vec<(Uuid, Uuid)>, MessageError> {
    let rows = sqlx::query_as::<_, (Uuid, Uuid)>(
        "SELECT cm.org_id, cm.user_id \
         FROM conversation_members cm \
         JOIN org_members om ON om.org_id = cm.org_id AND om.user_id = cm.user_id \
         JOIN users u ON u.id = cm.user_id \
         WHERE cm.conversation_id = $1 \
           AND om.deactivated_at IS NULL \
           AND u.status = 'active' \
           AND EXISTS ( \
               SELECT 1 FROM permission_tuples pt \
               WHERE pt.org_id = cm.org_id \
                 AND pt.object_type = 'conversation' \
                 AND pt.object_id = cm.conversation_id \
                 AND pt.relation = 'member' \
                 AND pt.subject_type = CASE WHEN om.role = 'guest' THEN 'guest' ELSE 'user' END \
                 AND pt.subject_id = cm.user_id \
                 AND pt.subject_relation IS NULL \
           ) \
         ORDER BY cm.org_id ASC, cm.user_id ASC",
    )
    .bind(conversation_id)
    .fetch_all(&mut *conn)
    .await?;

    Ok(rows)
}

pub(crate) async fn hydrate_attachments<'e, E>(
    executor: E,
    message_ids: &[Uuid],
) -> Result<HashMap<Uuid, Vec<Attachment>>, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let mut map: HashMap<Uuid, Vec<Attachment>> = HashMap::new();
    if message_ids.is_empty() {
        return Ok(map);
    }

    let rows = sqlx::query_as::<
        _,
        (
            Uuid,
            Uuid,
            String,
            String,
            i64,
            Option<i32>,
            Option<Vec<u8>>,
        ),
    >(
        "SELECT ma.message_id, ma.blob_id, b.filename, b.content_type, b.size, \
                ma.duration_ms, ma.waveform \
         FROM message_attachments ma \
         JOIN blobs b ON b.id = ma.blob_id \
         WHERE ma.message_id = ANY($1) \
         ORDER BY ma.message_id, ma.position ASC",
    )
    .bind(message_ids)
    .fetch_all(executor)
    .await?;

    for (message_id, blob_id, filename, content_type, size_bytes, duration_ms, waveform) in rows {
        map.entry(message_id).or_default().push(Attachment {
            blob_id,
            filename,
            content_type,
            size_bytes,
            duration_ms,
            waveform,
        });
    }
    Ok(map)
}

/// Loads all reactions for `message_ids` in a single batched query ordered by each emoji's first
/// reaction row id (UUID v7), capping `user_ids` at [`MAX_LISTED_REACTORS`] while keeping `count`
/// exact.
pub(crate) async fn hydrate_reactions<'e, E>(
    executor: E,
    message_ids: &[Uuid],
) -> Result<HashMap<Uuid, Vec<Reaction>>, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let mut map: HashMap<Uuid, Vec<Reaction>> = HashMap::new();
    if message_ids.is_empty() {
        return Ok(map);
    }

    let max_listed = i64::try_from(MAX_LISTED_REACTORS).unwrap_or(50);
    let rows = sqlx::query_as::<_, (Uuid, String, i64, Vec<Uuid>)>(
        "SELECT message_id, \
                emoji, \
                COUNT(*)::bigint AS total_count, \
                ARRAY_AGG(user_id ORDER BY id ASC) FILTER (WHERE rn <= $2) AS user_ids \
         FROM ( \
             SELECT message_id, \
                    emoji, \
                    user_id, \
                    id, \
                    ROW_NUMBER() OVER (PARTITION BY message_id, emoji ORDER BY id ASC) AS rn \
             FROM message_reactions \
             WHERE message_id = ANY($1) \
         ) sub \
         GROUP BY message_id, emoji \
         ORDER BY message_id, MIN(id::text) ASC, emoji ASC",
    )
    .bind(message_ids)
    .bind(max_listed)
    .fetch_all(executor)
    .await?;

    for (message_id, emoji, count, user_ids) in rows {
        map.entry(message_id).or_default().push(Reaction {
            emoji,
            count,
            user_ids,
        });
    }
    Ok(map)
}

macro_rules! message_select_cols {
    () => {
        "id, conversation_id, seq, sender_id, kind, body, \
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
         thread_root_id, \
         reply_count::bigint AS reply_count, \
         to_char(last_reply_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS last_reply_at, \
         to_char(pinned_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS pinned_at, \
         pinned_by, \
         mention_user_ids, \
         mention_group_ids, \
         has_mention_all, \
         to_char(buzzed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS buzzed_at, \
         rev, \
         reply_to_message_id, \
         payload"
    };
}

pub(crate) struct RawMessageRow {
    pub id: Uuid,
    pub conversation_id: Uuid,
    pub seq: i64,
    pub sender_id: Uuid,
    pub kind: MessageKind,
    pub body: String,
    pub created_at: String,
    pub thread_root_id: Option<Uuid>,
    pub reply_count: i64,
    pub last_reply_at: Option<String>,
    pub pinned_at: Option<String>,
    pub pinned_by: Option<Uuid>,
    pub mention_user_ids: Vec<Uuid>,
    pub mention_group_ids: Vec<Uuid>,
    pub has_mention_all: bool,
    pub buzzed_at: Option<String>,
    pub rev: i64,
    pub card: Option<CardView>,
    pub system: Option<SystemInfo>,
    /// The message this one quotes, if any (W2-17). The quote summary is rendered by `hydrate`.
    pub reply_to_message_id: Option<Uuid>,
}

impl RawMessageRow {
    pub fn into_message(self, attachments: Vec<Attachment>, reactions: Vec<Reaction>) -> Message {
        Message {
            id: self.id,
            conversation_id: self.conversation_id,
            seq: self.seq,
            sender_id: self.sender_id,
            kind: self.kind,
            body: self.body,
            attachments,
            created_at: self.created_at,
            thread_root_id: self.thread_root_id,
            reply_count: self.reply_count,
            last_reply_at: self.last_reply_at,
            reactions,
            pinned_at: self.pinned_at,
            pinned_by: self.pinned_by,
            mention_user_ids: self.mention_user_ids,
            mention_group_ids: self.mention_group_ids,
            has_mention_all: self.has_mention_all,
            buzzed_at: self.buzzed_at,
            rev: self.rev,
            card: self.card,
            system: self.system,
            quoted_message: None,
        }
    }
}

pub(crate) fn parse_raw_message_row(
    row: &sqlx::postgres::PgRow,
) -> Result<RawMessageRow, MessageError> {
    let kind_raw: String = row.try_get("kind")?;
    let kind = MessageKind::parse(&kind_raw)
        .ok_or_else(|| MessageError::Internal(format!("unknown message kind: {kind_raw}")))?;
    let payload: Option<serde_json::Value> = row.try_get("payload")?;
    let (card, system) = parse_payload(kind, payload.as_ref())?;
    Ok(RawMessageRow {
        card,
        system,
        id: row.try_get("id")?,
        conversation_id: row.try_get("conversation_id")?,
        seq: row.try_get("seq")?,
        sender_id: row.try_get("sender_id")?,
        kind,
        body: row.try_get("body")?,
        created_at: row.try_get("created_at")?,
        thread_root_id: row.try_get("thread_root_id")?,
        reply_count: row.try_get("reply_count")?,
        last_reply_at: row.try_get("last_reply_at")?,
        pinned_at: row.try_get("pinned_at")?,
        pinned_by: row.try_get("pinned_by")?,
        mention_user_ids: row.try_get("mention_user_ids")?,
        mention_group_ids: row.try_get("mention_group_ids")?,
        has_mention_all: row.try_get("has_mention_all")?,
        buzzed_at: row.try_get("buzzed_at")?,
        rev: row.try_get("rev")?,
        reply_to_message_id: row.try_get("reply_to_message_id")?,
    })
}

/// Reads the `card` or `system` view from `messages.payload`. A text message has no payload.
/// Stored shapes (docs/chat.md, PR3b): card `{ v, cardType, state, view }`, system
/// `{ v, type, actorId, userIds }`.
fn parse_payload(
    kind: MessageKind,
    payload: Option<&serde_json::Value>,
) -> Result<(Option<CardView>, Option<SystemInfo>), MessageError> {
    match (kind, payload) {
        (MessageKind::Text, _) => Ok((None, None)),
        (_, None) => Err(MessageError::Internal(format!(
            "{} message has no payload",
            kind.as_str()
        ))),
        (MessageKind::Card, Some(payload)) => {
            let view = payload
                .get("view")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            let card = serde_json::from_value::<CardView>(view)
                .map_err(|err| MessageError::Internal(format!("card payload: {err}")))?;
            Ok((Some(card), None))
        }
        (MessageKind::System, Some(payload)) => {
            let info = serde_json::from_value::<SystemInfo>(payload.clone())
                .map_err(|err| MessageError::Internal(format!("system payload: {err}")))?;
            Ok((None, Some(info)))
        }
    }
}

/// A message by id, or `None` when it is unknown or hidden by `cut` (the viewer's hidden-through
/// seq, 0 for none). A hidden message reads as unknown everywhere (W2-13).
pub(crate) async fn fetch_message_by_id<'e, E>(
    executor: E,
    conversation_id: Uuid,
    message_id: Uuid,
    cut: i64,
) -> Result<Option<RawMessageRow>, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let maybe_row = sqlx::query(concat!(
        "SELECT ",
        message_select_cols!(),
        " FROM messages \
          WHERE conversation_id = $1 AND id = $2 AND seq > $3 AND thread_seq > $3"
    ))
    .bind(conversation_id)
    .bind(message_id)
    .bind(cut)
    .fetch_optional(executor)
    .await?;

    maybe_row.as_ref().map(parse_raw_message_row).transpose()
}

pub(crate) async fn fetch_message_rows<'e, E>(
    executor: E,
    conversation_id: Uuid,
    ascending: bool,
    cmp_seq: Option<i64>,
    fetch_limit: i64,
    cut: i64,
) -> Result<Vec<RawMessageRow>, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let sql = if ascending {
        concat!(
            "SELECT ",
            message_select_cols!(),
            " FROM messages \
             WHERE conversation_id = $1 AND ($2::bigint IS NULL OR seq > $2) \
               AND seq > $4 AND thread_seq > $4 \
             ORDER BY seq ASC \
             LIMIT $3"
        )
    } else {
        concat!(
            "SELECT ",
            message_select_cols!(),
            " FROM messages \
             WHERE conversation_id = $1 AND ($2::bigint IS NULL OR seq < $2) \
               AND seq > $4 AND thread_seq > $4 \
             ORDER BY seq DESC \
             LIMIT $3"
        )
    };

    let rows = sqlx::query(sql)
        .bind(conversation_id)
        .bind(cmp_seq)
        .bind(fetch_limit)
        .bind(cut)
        .fetch_all(executor)
        .await?;

    rows.iter().map(parse_raw_message_row).collect()
}

pub(crate) async fn fetch_reply_rows<'e, E>(
    executor: E,
    conversation_id: Uuid,
    root_id: Uuid,
    ascending: bool,
    cmp_seq: Option<i64>,
    fetch_limit: i64,
    cut: i64,
) -> Result<Vec<RawMessageRow>, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let sql = if ascending {
        concat!(
            "SELECT ",
            message_select_cols!(),
            " FROM messages \
             WHERE conversation_id = $1 AND thread_root_id = $4 AND ($2::bigint IS NULL OR seq > $2) \
               AND seq > $5 AND thread_seq > $5 \
             ORDER BY seq ASC \
             LIMIT $3"
        )
    } else {
        concat!(
            "SELECT ",
            message_select_cols!(),
            " FROM messages \
             WHERE conversation_id = $1 AND thread_root_id = $4 AND ($2::bigint IS NULL OR seq < $2) \
               AND seq > $5 AND thread_seq > $5 \
             ORDER BY seq DESC \
             LIMIT $3"
        )
    };

    let rows = sqlx::query(sql)
        .bind(conversation_id)
        .bind(cmp_seq)
        .bind(fetch_limit)
        .bind(root_id)
        .bind(cut)
        .fetch_all(executor)
        .await?;

    rows.iter().map(parse_raw_message_row).collect()
}

pub(crate) async fn fetch_pin_rows<'e, E>(
    executor: E,
    conversation_id: Uuid,
    cursor: Option<&PinCursor>,
    fetch_limit: i64,
    cut: i64,
) -> Result<Vec<(RawMessageRow, String)>, MessageError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let cursor_pa = cursor.map(|c| c.pa.as_str());
    let cursor_id = cursor.map(|c| c.id);

    let rows = sqlx::query(concat!(
        "SELECT ",
        message_select_cols!(),
        ", to_char(pinned_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS cursor_pa \
         FROM messages \
         WHERE conversation_id = $1 \
           AND pinned_at IS NOT NULL \
           AND seq > $5 AND thread_seq > $5 \
           AND ($2::timestamptz IS NULL OR (pinned_at, id) < ($2::timestamptz, $3::uuid)) \
         ORDER BY pinned_at DESC, id DESC \
         LIMIT $4"
    ))
    .bind(conversation_id)
    .bind(cursor_pa)
    .bind(cursor_id)
    .bind(fetch_limit)
    .bind(cut)
    .fetch_all(executor)
    .await?;

    rows.iter()
        .map(|row| Ok((parse_raw_message_row(row)?, row.try_get("cursor_pa")?)))
        .collect()
}
