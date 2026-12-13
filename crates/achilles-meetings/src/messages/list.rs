//! Paginated message history for a meeting, filtered to sessions the caller may read.

use achilles_message::{
    MessageCursor, MessageDirection, MessageListParams, encode_cursor, parse_message_page,
};
use uuid::Uuid;

use super::types::{MeetingMessage, parse_message_row};
use crate::caller::Caller;
use crate::error::MeetingError;
use crate::service::MeetingService;
use crate::session_access::{ReadableSessions, can_read_session_predicate};
use crate::types::Page;

impl MeetingService {
    /// Pages messages in `meeting_id` across the sessions `caller` may read, ascending by `seq`.
    pub async fn list_meeting_messages(
        &self,
        caller: &Caller,
        meeting_id: Uuid,
        params: &MessageListParams,
    ) -> Result<Page<MeetingMessage>, MeetingError> {
        let _media = self.media.as_deref().ok_or(MeetingError::Unavailable)?;
        self.require_participant(caller, meeting_id).await?;

        let readable = self.readable_sessions(caller, meeting_id).await?;
        let page = parse_message_page(meeting_id, params)?;

        if matches!(&readable, ReadableSessions::Only(sessions) if sessions.is_empty()) {
            return Ok(Page {
                data: Vec::new(),
                next_cursor: None,
            });
        }

        let fetch_limit = i64::from(page.limit) + 1;
        let ascending = page.direction == MessageDirection::Forward;
        let (seq_cmp, order_dir) = if ascending {
            (">", "ASC")
        } else {
            ("<", "DESC")
        };
        let predicate = can_read_session_predicate("mm.session_number");
        let seq_filter = if page.seq.is_some() {
            format!("AND mm.seq {seq_cmp} $4 ")
        } else {
            String::new()
        };
        let limit_param = if page.seq.is_some() { "$5" } else { "$4" };

        let sql = format!(
            "SELECT mm.id, mm.meeting_id, mm.session_number, mm.seq, mm.sender_id, mm.body, \
                    to_char(mm.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
             FROM meeting_messages mm \
             JOIN meetings m ON m.id = mm.meeting_id \
             JOIN meeting_participants mp \
               ON mp.meeting_id = m.id \
              AND mp.participant_org_id = $2 \
              AND mp.user_id = $3 \
             JOIN org_members om \
               ON om.org_id = mp.participant_org_id \
              AND om.user_id = mp.user_id \
             JOIN users u ON u.id = om.user_id \
             WHERE mm.meeting_id = $1 \
               AND m.org_id = $2 \
               AND m.kind <> 'call' \
               {seq_filter}\
               AND {predicate} \
             ORDER BY mm.seq {order_dir} \
             LIMIT {limit_param}"
        );

        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(meeting_id)
            .bind(caller.org_id)
            .bind(caller.user_id);
        if let Some(seq) = page.seq {
            query = query.bind(seq);
        }
        let rows = query.bind(fetch_limit).fetch_all(&self.pool).await?;

        let mut messages = Vec::with_capacity(rows.len());
        for row in &rows {
            messages.push(parse_message_row(row)?);
        }

        let limit_usize = usize::try_from(page.limit).unwrap_or(usize::MAX);
        let has_more = messages.len() > limit_usize;
        if has_more {
            messages.truncate(limit_usize);
        }
        if !ascending {
            messages.reverse();
        }

        let next_cursor = if has_more {
            let anchor = match page.direction {
                MessageDirection::Forward => messages.last().map(|m| m.seq),
                MessageDirection::Backward => messages.first().map(|m| m.seq),
            };
            anchor
                .map(|seq| {
                    encode_cursor(&MessageCursor {
                        v: 1,
                        cid: meeting_id,
                        dir: page.direction,
                        seq,
                    })
                })
                .transpose()?
        } else {
            None
        };

        Ok(Page {
            data: messages,
            next_cursor,
        })
    }
}
