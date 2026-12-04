//! The admin Chats list (`GET /v1/admin/conversations`, docs/chat.md "W2-11 additions"). The query
//! parsing lives in `admin_query.rs`; this file checks the role and runs one keyset page per call.
//! Reads are not audited, as `/v1/admin/users` is not.

use sqlx::Row;

use super::MessageService;
use crate::admin_query::{AdminChatPageRequest, AdminChatRow, AdminChatState, cursor_after};
use crate::archive::eligible_member_exists_sql;
use crate::caller::Caller;
use crate::error::MessageError;
use crate::types::Page;

impl MessageService {
    /// One page of the admin list for the caller's org: channels only, newest first by the state's
    /// time (`created_at`, `archived_at` or `dissolved_at`), ties broken by id. Metadata only.
    pub async fn list_admin_conversations(
        &self,
        caller: &Caller,
        request: AdminChatPageRequest,
    ) -> Result<Page<AdminChatRow>, MessageError> {
        if !caller.is_org_admin() {
            return Err(MessageError::PermissionDenied);
        }
        let state = request.state;
        let (sort_column, state_filter) = match state {
            AdminChatState::Orphaned => (
                "c.created_at",
                format!(
                    "c.dissolved_at IS NULL AND NOT {}",
                    eligible_member_exists_sql("c.id")
                ),
            ),
            AdminChatState::Archived => (
                "c.archived_at",
                "c.archived_at IS NOT NULL AND c.dissolved_at IS NULL".to_owned(),
            ),
            AdminChatState::Dissolved => {
                ("c.dissolved_at", "c.dissolved_at IS NOT NULL".to_owned())
            }
        };
        // The keyset bound: `$3` and `$4` are NULL on the first page, so the same SQL serves every page.
        let sql = format!(
            "SELECT c.id, c.name, c.created_by, c.archived_by, c.dissolved_by, \
                    to_char({sort_column} AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS sort_key, \
                    to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                    to_char(c.archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS archived_at, \
                    to_char(c.dissolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS dissolved_at, \
                    (SELECT count(*) FROM conversation_members cm WHERE cm.conversation_id = c.id) AS member_count, \
                    (SELECT cm.user_id FROM conversation_members cm \
                       WHERE cm.conversation_id = c.id AND cm.role = 'owner') AS owner_id, \
                    NOT {eligible} AS is_orphaned \
             FROM conversations c \
             WHERE c.org_id = $1 AND c.kind = 'channel' AND {state_filter} \
               AND ($3::timestamptz IS NULL OR ({sort_column}, c.id) < ($3::timestamptz, $4::uuid)) \
             ORDER BY {sort_column} DESC, c.id DESC \
             LIMIT $2",
            eligible = eligible_member_exists_sql("c.id"),
        );

        let (cursor_time, cursor_id) = match &request.cursor {
            Some(cursor) => (Some(cursor.t.clone()), Some(cursor.id)),
            None => (None, None),
        };
        // Only constant fragments and fixed column names are composed here; no request value enters the text.
        let fetched = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(caller.org_id)
            .bind(i64::from(request.limit) + 1)
            .bind(cursor_time)
            .bind(cursor_id)
            .fetch_all(&self.pool)
            .await?;

        let mut rows = fetched
            .iter()
            .map(|row| -> Result<AdminChatRow, sqlx::Error> {
                Ok(AdminChatRow {
                    id: row.try_get("id")?,
                    name: row.try_get("name")?,
                    state,
                    member_count: row.try_get("member_count")?,
                    owner_id: row.try_get("owner_id")?,
                    is_orphaned: row.try_get("is_orphaned")?,
                    created_by: row.try_get("created_by")?,
                    created_at: row.try_get("created_at")?,
                    archived_at: row.try_get("archived_at")?,
                    archived_by: row.try_get("archived_by")?,
                    dissolved_at: row.try_get("dissolved_at")?,
                    dissolved_by: row.try_get("dissolved_by")?,
                    sort_key: row.try_get("sort_key")?,
                })
            })
            .collect::<Result<Vec<_>, sqlx::Error>>()?;

        let limit = usize::try_from(request.limit).unwrap_or(usize::MAX);
        if rows.len() > limit {
            rows.truncate(limit);
            let next_cursor = match rows.last() {
                Some(last) => Some(cursor_after(state, last)?),
                None => None,
            };
            Ok(Page {
                data: rows,
                next_cursor,
            })
        } else {
            Ok(Page {
                data: rows,
                next_cursor: None,
            })
        }
    }
}
