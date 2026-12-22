//! The rebuild of a room (W4-3 PR B, plan item 12). After a failed apply or append the room reloads
//! the store and rebuilds its document. The members get the difference from the document they had,
//! so a commit whose reply was lost still reaches them.

use std::sync::Arc;

use achilles_crdt::CrdtError;
use yrs::{ReadTxn, StateVector, Transact};

use super::members::{SYNC_BLOCKING_THRESHOLD, encoded};
use super::{End, Flow, Room, Sizes, doc};
use crate::protocol::{
    CLOSE_FORBIDDEN, CLOSE_STALE_GENERATION, CLOSE_TRY_AGAIN_LATER, Close, ServerFrame,
};

impl Room {
    /// Reloads the store and rebuilds the document. `pre_sv` is the state vector of the document the
    /// members were last sent everything of.
    pub(crate) async fn rebuild(&mut self, pre_sv: StateVector) -> Flow {
        let store = Arc::clone(&self.shared.store);
        let limit = self.shared.config.store_timeout;
        let loaded =
            tokio::time::timeout(limit, store.load_state(self.org_id, self.asset_id)).await;
        let state = match loaded {
            Ok(Ok(state)) => state,
            Ok(Err(CrdtError::AssetNotFound | CrdtError::AssetTrashed)) => {
                return Flow::End(End {
                    members: Some(Close::coded(CLOSE_FORBIDDEN)),
                    joins: Some(Close::coded(CLOSE_FORBIDDEN)),
                    checkpoint: true,
                    done: None,
                });
            }
            _ => {
                return Flow::End(End {
                    members: Some(Close::plain(CLOSE_TRY_AGAIN_LATER)),
                    joins: Some(Close::plain(CLOSE_TRY_AGAIN_LATER)),
                    checkpoint: true,
                    done: None,
                });
            }
        };
        if state.generation != self.generation {
            return Flow::End(End {
                members: Some(Close::coded(CLOSE_STALE_GENERATION)),
                // A queued join may name the new generation, so it gets a fresh room to judge it.
                joins: None,
                checkpoint: false,
                done: None,
            });
        }
        let last_seq = state.last_seq;
        let handler = Arc::clone(&self.handler);
        let built =
            tokio::task::spawn_blocking(move || doc::build_live(&state, handler.as_ref())).await;
        let Ok(Some((live, real))) = built else {
            return Flow::End(End {
                members: Some(Close::plain(CLOSE_TRY_AGAIN_LATER)),
                joins: Some(Close::plain(CLOSE_TRY_AGAIN_LATER)),
                checkpoint: true,
                done: None,
            });
        };
        // Above the join threshold the diff is encoded on the blocking pool, not the actor.
        let diff = if real > SYNC_BLOCKING_THRESHOLD {
            let doc = live.doc.clone();
            match tokio::task::spawn_blocking(move || {
                doc.transact().encode_state_as_update_v1(&pre_sv)
            })
            .await
            {
                Ok(diff) => diff,
                Err(_) => {
                    return Flow::End(End {
                        members: Some(Close::plain(CLOSE_TRY_AGAIN_LATER)),
                        joins: Some(Close::plain(CLOSE_TRY_AGAIN_LATER)),
                        checkpoint: true,
                        done: None,
                    });
                }
            }
        } else {
            live.doc.transact().encode_state_as_update_v1(&pre_sv)
        };
        self.live = Some(live);
        self.last_seq = last_seq;
        self.sizes = Sizes {
            estimate: real,
            real,
            applied_since: 0,
            deleted_since: false,
        };
        self.refresh_cost();
        if !doc::is_empty_update(&diff) {
            let frame = encoded(&ServerFrame::Update {
                generation: self.generation,
                update: diff,
            });
            let overflow = self.fan_out(&frame, None, |_| true);
            self.close_conns(overflow, Close::plain(CLOSE_TRY_AGAIN_LATER));
        }
        Flow::Continue
    }
}
