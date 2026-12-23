//! The members of a room: the join that admits a socket, the leave and close that remove one, and the
//! fan-out of a frame to the others (W4-3 PR B, plan items 9, 10 and 14).

use std::collections::HashMap;
use std::sync::Arc;

use achilles_auth::SessionContext;
use serde_json::Value;
use tokio::sync::watch;
use tokio::time::Instant;
use uuid::Uuid;
use yrs::updates::encoder::Encode;
use yrs::{ReadTxn, Transact};

use super::{Join, JoinReply, Room};
use crate::access::DocRole;
use crate::outbox::{Outbox, PushError};
use crate::protocol::{
    CLOSE_INVALID_FRAME, CLOSE_STALE_GENERATION, CLOSE_TOO_COSTLY, CLOSE_TRY_AGAIN_LATER, Close,
    ServerFrame, encode_comments_frame, encode_server_frame,
};

/// One socket that is a member of the room.
pub(crate) struct Member {
    pub(crate) conn: Uuid,
    pub(crate) user_id: Uuid,
    pub(crate) role: DocRole,
    pub(crate) display_name: String,
    pub(crate) session: watch::Receiver<SessionContext>,
    pub(crate) outbox: Arc<Outbox>,
    /// The awareness counter when the member joined. A change made later is sent to it.
    pub(crate) joined_seq: u64,
    /// The member's current awareness state; `None` when it never set one or cleared it.
    pub(crate) awareness: Option<Value>,
    /// The awareness counter of the member's last awareness change.
    pub(crate) awareness_seq: u64,
    pub(crate) awareness_pending: bool,
    /// True once the member has set an awareness state, so its leave is announced.
    pub(crate) ever_aware: bool,
}

#[derive(Default)]
pub(crate) struct Members {
    by_conn: HashMap<Uuid, Member>,
    /// Counts the joins' order and the awareness changes.
    pub(crate) seq: u64,
    /// When the pending awareness changes are flushed, if any are pending.
    pub(crate) flush_due: Option<Instant>,
}

impl Members {
    pub(crate) fn is_empty(&self) -> bool {
        self.by_conn.is_empty()
    }

    pub(crate) fn contains(&self, conn: &Uuid) -> bool {
        self.by_conn.contains_key(conn)
    }

    pub(crate) fn get(&self, conn: &Uuid) -> Option<&Member> {
        self.by_conn.get(conn)
    }

    pub(crate) fn get_mut(&mut self, conn: &Uuid) -> Option<&mut Member> {
        self.by_conn.get_mut(conn)
    }

    pub(crate) fn insert(&mut self, conn: Uuid, member: Member) {
        self.by_conn.insert(conn, member);
    }

    pub(crate) fn remove(&mut self, conn: &Uuid) -> Option<Member> {
        self.by_conn.remove(conn)
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = (&Uuid, &Member)> {
        self.by_conn.iter()
    }

    pub(crate) fn iter_mut(&mut self) -> impl Iterator<Item = (&Uuid, &mut Member)> {
        self.by_conn.iter_mut()
    }

    pub(crate) fn drain(&mut self) -> Vec<Member> {
        self.by_conn.drain().map(|(_, member)| member).collect()
    }

    /// Each member's connection and session, for a revalidation round.
    pub(crate) fn sessions(&self, user: Option<Uuid>) -> Vec<(Uuid, SessionContext)> {
        self.by_conn
            .iter()
            .filter(|(_, member)| user.is_none_or(|user| member.user_id == user))
            .map(|(conn, member)| (*conn, member.session.borrow().clone()))
            .collect()
    }
}

/// The wire name of a role, as the awareness JSON carries it.
pub(crate) fn role_name(role: DocRole) -> &'static str {
    match role {
        DocRole::Viewer => "viewer",
        DocRole::Commenter => "commenter",
        DocRole::Editor => "editor",
    }
}

/// Encodes one frame for queueing. A broadcast shares the one allocation across its recipients.
pub(crate) fn encoded(frame: &ServerFrame) -> Arc<[u8]> {
    encode_server_frame(frame).into()
}

/// Above this estimated document size a join SYNC (and a rebuild diff) is encoded on the
/// blocking pool instead of the room actor.
pub(crate) const SYNC_BLOCKING_THRESHOLD: usize = 256 * 1024;

impl Room {
    /// Admits a socket. Its SYNC is queued first, then the awareness of the members already there,
    /// so the joiner is current before any later frame reaches it. A large SYNC is encoded on
    /// the blocking pool; the join is still one actor step, so no update lands between adding
    /// the member and computing its SYNC.
    pub(crate) async fn on_join(&mut self, join: Join) {
        let Join {
            conn,
            user_id,
            epoch,
            generation,
            state_vector,
            access,
            session,
            outbox,
            reply,
        } = join;
        if epoch
            != self
                .shared
                .access_epoch
                .load(std::sync::atomic::Ordering::SeqCst)
        {
            let _ = reply.send(JoinReply::StaleEpoch);
            return;
        }
        if generation != self.generation {
            let _ = reply.send(JoinReply::Refused(Close::coded(CLOSE_STALE_GENERATION)));
            return;
        }
        let Some(doc) = self.doc() else {
            let _ = reply.send(JoinReply::Refused(Close::plain(CLOSE_TRY_AGAIN_LATER)));
            return;
        };
        let (_server_sv, sync) = if self.sizes.estimate > SYNC_BLOCKING_THRESHOLD {
            #[cfg(feature = "test-support")]
            if let Some(gate) = self.shared.join_pause() {
                gate.park().await;
            }
            let doc = doc.clone();
            let generation = self.generation;
            let role = access.role;
            let client_sv = state_vector.clone();
            match tokio::task::spawn_blocking(move || {
                let txn = doc.transact();
                let server_sv = txn.state_vector();
                let diff = txn.encode_state_as_update_v1(&client_sv);
                let sync = encoded(&ServerFrame::Sync {
                    generation,
                    role,
                    state_vector: server_sv.encode_v1(),
                    diff,
                });
                (server_sv, sync)
            })
            .await
            {
                Ok(pair) => pair,
                Err(_) => {
                    let _ = reply.send(JoinReply::Refused(Close::plain(CLOSE_TRY_AGAIN_LATER)));
                    return;
                }
            }
        } else {
            let (server_sv, diff) = {
                let txn = doc.transact();
                (
                    txn.state_vector(),
                    txn.encode_state_as_update_v1(&state_vector),
                )
            };
            let sync = encoded(&ServerFrame::Sync {
                generation: self.generation,
                role: access.role,
                state_vector: server_sv.encode_v1(),
                diff,
            });
            (server_sv, sync)
        };
        // The blocking encode above awaited: a recheck may have bumped the epoch meanwhile.
        // Check it once more before anything is queued for this joiner.
        if epoch
            != self
                .shared
                .access_epoch
                .load(std::sync::atomic::Ordering::SeqCst)
        {
            let _ = reply.send(JoinReply::StaleEpoch);
            return;
        }
        let cap = self.shared.config.outbound_queue_bytes;
        if sync.len() > cap {
            let _ = reply.send(JoinReply::Refused(Close::state_refetch()));
            return;
        }
        let mut frames = vec![sync];
        for (_, other) in self.members.iter() {
            if let Some(state) = &other.awareness {
                frames.push(super::awareness::frame_for(other, state));
            }
        }
        let total: usize = frames.iter().map(|frame| frame.len()).sum();
        if total > cap {
            let _ = reply.send(JoinReply::Refused(Close::plain(CLOSE_TRY_AGAIN_LATER)));
            return;
        }
        for frame in frames {
            if outbox.push(frame).is_err() {
                let _ = reply.send(JoinReply::Refused(Close::plain(CLOSE_TRY_AGAIN_LATER)));
                return;
            }
        }
        let member = Member {
            conn,
            user_id,
            role: access.role,
            display_name: access.display_name,
            session,
            outbox,
            joined_seq: self.members.seq,
            awareness: None,
            awareness_seq: 0,
            awareness_pending: false,
            ever_aware: false,
        };
        self.members.insert(conn, member);
        self.grace_due = None;
        if reply.send(JoinReply::Admitted).is_err() {
            // The socket ended while it waited: it will never send its leave, so the room drops
            // it now — through the same leave path, which also restores the grace timer the
            // join cleared. Removing it bare would leave an empty room that never ends.
            self.leave(conn);
        }
    }

    /// Sends the `COMMENTS` hint to every member who may read comments, by the role the room
    /// holds now. A member whose queue is full misses it: a client refetches anyway.
    pub(crate) fn on_comments(&mut self, json: Vec<u8>) {
        let frame: Arc<[u8]> = encode_comments_frame(&json).into();
        let _ = self.fan_out(&frame, None, |member| member.role >= DocRole::Commenter);
    }

    /// A socket is gone: it leaves the room, and the others hear of it when it had set awareness.
    pub(crate) fn on_leave(&mut self, conn: Uuid) {
        let overflow = self.leave(conn);
        self.close_conns(overflow, Close::plain(CLOSE_TRY_AGAIN_LATER));
    }

    /// Removes `conn` and announces its leave. Returns the recipients whose queue is full, so the
    /// caller closes them.
    pub(crate) fn leave(&mut self, conn: Uuid) -> Vec<Uuid> {
        self.parked.remove(conn);
        let Some(member) = self.members.remove(&conn) else {
            return Vec::new();
        };
        let mut overflow = Vec::new();
        if member.ever_aware {
            let frame = super::awareness::frame_leave(&member);
            overflow = self.fan_out(&frame, None, |_| true);
        }
        if self.members.is_empty() {
            self.grace_due = Some(Instant::now() + self.shared.config.join_grace);
        }
        overflow
    }

    /// Closes each member in `conns` with `close` and removes it. A member whose close is a 4400 or
    /// a 4413 is a strike against its user (plan item 20). A member closed only because a leave announcement
    /// overflowed its queue is a bystander: it gets 1013, and no strike.
    pub(crate) fn close_conns(&mut self, conns: Vec<Uuid>, close: Close) {
        let mut queue: Vec<(Uuid, Close)> = conns.into_iter().map(|conn| (conn, close)).collect();
        while let Some((conn, close)) = queue.pop() {
            let Some(member) = self.members.get(&conn) else {
                continue;
            };
            member.outbox.close_dropping_queued(close);
            let user = member.user_id;
            if matches!(close.code, CLOSE_INVALID_FRAME | CLOSE_TOO_COSTLY) {
                self.record_strike(user);
            }
            queue.extend(
                self.leave(conn)
                    .into_iter()
                    .map(|conn| (conn, Close::plain(CLOSE_TRY_AGAIN_LATER))),
            );
        }
    }

    /// Sends `frame` to the members that `only` accepts, except `skip`. Returns the recipients whose
    /// queue is full: the caller closes them 1013.
    pub(crate) fn fan_out(
        &mut self,
        frame: &Arc<[u8]>,
        skip: Option<Uuid>,
        only: impl Fn(&Member) -> bool,
    ) -> Vec<Uuid> {
        let mut overflow = Vec::new();
        for (conn, member) in self.members.iter_mut() {
            if Some(*conn) == skip || !only(member) {
                continue;
            }
            if let Err(PushError::Full) = member.outbox.push(Arc::clone(frame)) {
                overflow.push(*conn);
            }
        }
        overflow
    }

    pub(crate) fn record_strike(&self, user: Uuid) {
        crate::manager::lock(&self.shared.strikes).record(self.asset_id, user, Instant::now());
    }

    /// Acknowledges the sender's frame with the room's last seq. A full queue closes the sender.
    pub(crate) fn ack(&mut self, conn: Uuid) {
        let Some(member) = self.members.get(&conn) else {
            return;
        };
        let frame = encoded(&ServerFrame::Ack {
            generation: self.generation,
            seq: self.last_seq,
        });
        if let Err(PushError::Full) = member.outbox.push(frame) {
            self.close_conns(vec![conn], Close::plain(CLOSE_TRY_AGAIN_LATER));
        }
    }

    /// Refuses one member's frame: it is closed with `close`, and the others are not touched.
    pub(crate) fn reject(&mut self, conn: Uuid, close: Close) {
        self.close_conns(vec![conn], close);
    }
}
