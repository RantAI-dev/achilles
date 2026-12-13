//! Paginated message history for a meeting, filtered to sessions the caller may read.

use achilles_message::{
    MessageCursor, MessageDirection, MessageListParams, encode_cursor, parse_message_page,
};
use uuid::Uuid;

use super::types::{MeetingMessage, parse_message_row};
use crate::caller::Caller;
use crate::error::MeetingError;
use crate::service::MeetingService;
use crate::session_access::ReadableSessions;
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

        let sessions_filter: Option<&[i32]> = match &readable {
            ReadableSessions::All => None,
            ReadableSessions::Only(sessions) if sessions.is_empty() => {
                return Ok(Page {
                    data: Vec::new(),
                    next_cursor: None,
                });
            }
            ReadableSessions::Only(sessions) => Some(sessions.as_slice()),
        };

        let fetch_limit = i64::from(page.limit) + 1;
        let ascending = page.direction == MessageDirection::Forward;

        let sql = if ascending {
            "SELECT id, meeting_id, session_number, seq, sender_id, body, \
                    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
             FROM meeting_messages \
             WHERE meeting_id = $1 \
               AND ($2::int4[] IS NULL OR session_number = ANY($2)) \
               AND ($3::bigint IS NULL OR seq > $3) \
             ORDER BY seq ASC \
             LIMIT $4"
        } else {
            "SELECT id, meeting_id, session_number, seq, sender_id, body, \
                    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
             FROM meeting_messages \
             WHERE meeting_id = $1 \
               AND ($2::int4[] IS NULL OR session_number = ANY($2)) \
               AND ($3::bigint IS NULL OR seq < $3) \
             ORDER BY seq DESC \
             LIMIT $4"
        };

        let rows = sqlx::query(sql)
            .bind(meeting_id)
            .bind(sessions_filter)
            .bind(page.seq)
            .bind(fetch_limit)
            .fetch_all(&self.pool)
            .await?;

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
