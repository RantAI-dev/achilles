//! Awareness: who is where and what they show (W4-3 PR B, plan item 14). A member's state is sent to
//! the others on a trailing throttle, so a burst of changes costs one frame per interval. A member
//! who joins after a change gets it in its join snapshot instead.

use std::sync::Arc;

use serde_json::{Value, json};
use tokio::time::Instant;
use uuid::Uuid;

use super::Room;
use super::members::{Member, encoded, role_name};
use crate::protocol::{CLOSE_TRY_AGAIN_LATER, Close, ServerFrame};

/// The awareness frame that tells the room what `state` is for `conn`.
pub(crate) fn frame_for(member: &Member, state: &Value) -> Arc<[u8]> {
    encoded(&ServerFrame::Awareness {
        json: awareness_json(member, state),
    })
}

/// The awareness frame that says `member` left: its state is null.
pub(crate) fn frame_leave(member: &Member) -> Arc<[u8]> {
    frame_for(member, &Value::Null)
}

fn awareness_json(member: &Member, state: &Value) -> Vec<u8> {
    json!({
        "connId": member.conn.to_string(),
        "userId": member.user_id.to_string(),
        "displayName": member.display_name,
        "role": role_name(member.role),
        "state": state,
    })
    .to_string()
    .into_bytes()
}

impl Room {
    /// A member set (or, for `Value::Null`, cleared) its awareness. The change is sent at the next
    /// flush; a change that comes while one is pending joins it.
    pub(crate) fn on_awareness(&mut self, conn: Uuid, state: Value) {
        if !self.members.contains(&conn) {
            return;
        }
        self.members.seq += 1;
        let seq = self.members.seq;
        if self.members.flush_due.is_none() {
            self.members.flush_due = Some(Instant::now() + self.shared.config.awareness_interval);
        }
        let Some(member) = self.members.get_mut(&conn) else {
            return;
        };
        if state.is_null() {
            member.awareness = None;
        } else {
            member.awareness = Some(state);
            member.ever_aware = true;
        }
        member.awareness_seq = seq;
        member.awareness_pending = true;
    }

    /// Sends every pending awareness change to the members who were in the room when it happened.
    /// A full queue closes its member 1013.
    pub(crate) fn flush_awareness(&mut self) {
        self.members.flush_due = None;
        let mut changes = Vec::new();
        for (conn, member) in self.members.iter_mut() {
            if !member.awareness_pending {
                continue;
            }
            member.awareness_pending = false;
            let state = member.awareness.clone().unwrap_or(Value::Null);
            changes.push((*conn, member.awareness_seq, frame_for(member, &state)));
        }
        let mut overflow = Vec::new();
        for (sender, seq, frame) in changes {
            overflow
                .extend(self.fan_out(&frame, Some(sender), move |member| member.joined_seq < seq));
        }
        self.close_conns(overflow, Close::plain(CLOSE_TRY_AGAIN_LATER));
    }
}
