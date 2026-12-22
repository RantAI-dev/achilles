//! The commit of one applied update (W4-3 PR B, plan item 12). The store appends it at the room's
//! generation; only then is it broadcast and acknowledged. A failed append closes its sender, and a
//! second in a row ends the room, since the store may hold what the room does not.

use std::sync::Arc;

use achilles_crdt::CrdtError;
use uuid::Uuid;
use yrs::{ClientID, StateVector};

use super::members::encoded;
use super::{End, Flow, Room};
use crate::manager::lock;
use crate::protocol::{
    CLOSE_FORBIDDEN, CLOSE_STALE_GENERATION, CLOSE_TRY_AGAIN_LATER, Close, ServerFrame,
};

/// Consecutive failed appends that end the room.
const FAILURES_TO_END: u32 = 2;

impl Room {
    /// Appends `bytes` and, once it is stored, binds the sender's fresh client ids, broadcasts
    /// it and acknowledges the sender.
    pub(crate) async fn commit(
        &mut self,
        conn: Uuid,
        bytes: Vec<u8>,
        pre_sv: StateVector,
        fresh: &[ClientID],
        has_deletes: bool,
    ) -> Flow {
        let store = Arc::clone(&self.shared.store);
        let limit = self.shared.config.store_timeout;
        let batch = [bytes.as_slice()];
        let answer = tokio::time::timeout(
            limit,
            store.append_updates(self.org_id, self.asset_id, self.generation, &batch),
        )
        .await;
        match answer {
            Ok(Ok(ack)) => {
                // A first sequence past the next unused one means another writer stored
                // something this room does not have (an append that timed out here committed
                // late there). The update is acknowledged below, then the room rebuilds.
                let jumped = ack.first_seq != self.last_seq.saturating_add(1);
                let len = bytes.len();
                self.consecutive_failures = 0;
                self.last_seq = ack.last_seq;
                self.sizes.estimate = self.sizes.estimate.saturating_add(len);
                self.sizes.applied_since = self.sizes.applied_since.saturating_add(len);
                if has_deletes {
                    self.sizes.deleted_since = true;
                }
                self.refresh_cost();
                lock(&self.shared.rooms).mark_dirty(self.asset_id, self.room_id);
                if let Some(member) = self.members.get(&conn) {
                    let user = member.user_id;
                    for client in fresh {
                        self.bindings.entry(*client).or_insert(user);
                    }
                }
                let frame = encoded(&ServerFrame::Update {
                    generation: self.generation,
                    update: bytes,
                });
                let overflow = self.fan_out(&frame, Some(conn), |_| true);
                self.close_conns(overflow, Close::plain(CLOSE_TRY_AGAIN_LATER));
                self.ack(conn);
                if jumped {
                    return self.rebuild(pre_sv).await;
                }
                Flow::Continue
            }
            Ok(Err(CrdtError::StaleGeneration { .. })) => Flow::End(End {
                members: Some(Close::coded(CLOSE_STALE_GENERATION)),
                // A queued join may name the new generation, so it gets a fresh room to judge it.
                joins: None,
                checkpoint: false,
                done: None,
            }),
            Ok(Err(CrdtError::AssetTrashed | CrdtError::AssetNotFound)) => Flow::End(End {
                members: Some(Close::coded(CLOSE_FORBIDDEN)),
                joins: Some(Close::coded(CLOSE_FORBIDDEN)),
                checkpoint: true,
                done: None,
            }),
            Ok(Err(error)) => {
                tracing::warn!(asset_id = %self.asset_id, error = %error, "update append failed");
                self.append_failed(conn, pre_sv).await
            }
            Err(_) => {
                tracing::warn!(asset_id = %self.asset_id, "update append timed out");
                self.append_failed(conn, pre_sv).await
            }
        }
    }

    async fn append_failed(&mut self, conn: Uuid, pre_sv: StateVector) -> Flow {
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        if self.consecutive_failures >= FAILURES_TO_END {
            return Flow::End(End {
                members: Some(Close::plain(CLOSE_TRY_AGAIN_LATER)),
                joins: Some(Close::plain(CLOSE_TRY_AGAIN_LATER)),
                checkpoint: true,
                done: None,
            });
        }
        self.reject(conn, Close::plain(CLOSE_TRY_AGAIN_LATER));
        self.rebuild(pre_sv).await
    }

    /// Resizes the room's cost in the caps to its estimate.
    pub(crate) fn refresh_cost(&self) {
        let cost = u64::try_from(self.sizes.estimate)
            .unwrap_or(u64::MAX)
            .saturating_mul(self.shared.config.memory_multiple);
        lock(&self.shared.rooms).set_cost(self.asset_id, self.room_id, cost);
    }
}
