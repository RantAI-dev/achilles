//! The update pipeline (W4-3 PR B, plan items 11 and 12): one frame from one member is checked in
//! order, applied on a blocking thread, its blobs verified, and then committed. A frame that fails
//! any step closes its sender, and the room is rebuilt from the store so no unstored change stays.

use std::collections::BTreeSet;
use std::sync::Arc;

use achilles_crdt::{BlobCheckError, ChangeRecorder, CrdtAssetHandler};
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{IdSet, ReadTxn, StateVector, Transact, Update};

use super::{End, Flow, Live, Room, Sizes, doc};
use crate::access::DocRole;
use crate::protocol::{
    CLOSE_FORBIDDEN, CLOSE_INVALID_FRAME, CLOSE_MESSAGE_TOO_BIG, CLOSE_STALE_GENERATION,
    CLOSE_TRY_AGAIN_LATER, Close,
};

const MIB: usize = 1 << 20;

/// Why an apply did not take the update. The reason is logged, never sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Failure {
    /// yrs refused the update, or it leaves blocks waiting on predecessors.
    Apply,
    /// The handler refused the changes.
    Violation,
    /// The apply panicked.
    Panic,
}

/// What an apply that took the update found.
struct Applied {
    /// The update changed nothing: it is acknowledged without a store write.
    noop: bool,
    /// The blob ids the changed content references.
    blobs: BTreeSet<Uuid>,
}

impl Room {
    /// Handles one update frame from `conn`.
    pub(crate) async fn on_update(&mut self, conn: Uuid, generation: i64, bytes: Vec<u8>) -> Flow {
        let Ok(update) = Update::decode_v1(&bytes) else {
            self.reject(conn, Close::coded(CLOSE_INVALID_FRAME));
            return Flow::Continue;
        };
        if update.is_empty() {
            self.ack(conn);
            return Flow::Continue;
        }
        let Some(member) = self.members.get(&conn) else {
            return Flow::Continue;
        };
        let (user, role) = (member.user_id, member.role);
        if role < DocRole::Editor {
            self.reject(conn, Close::coded(CLOSE_FORBIDDEN));
            return Flow::Continue;
        }
        if generation != self.generation {
            self.reject(conn, Close::coded(CLOSE_STALE_GENERATION));
            return Flow::Continue;
        }
        let limits = self.handler.limits();
        if bytes.len() > limits.max_update_bytes {
            self.reject(conn, Close::plain(CLOSE_MESSAGE_TOO_BIG));
            return Flow::Continue;
        }
        let inserted = update.insertions(true);
        if !self.predecessors(&inserted) {
            self.reject(conn, Close::coded(CLOSE_INVALID_FRAME));
            return Flow::Continue;
        }
        if !self.owns(user, &inserted) {
            self.reject(conn, Close::coded(CLOSE_INVALID_FRAME));
            return Flow::Continue;
        }
        let clients: Vec<_> = inserted.iter().map(|(client, _)| *client).collect();
        let adds_content = !update.insertions(false).is_empty();
        if !self.fits(bytes.len(), adds_content, limits.max_document_bytes) {
            self.reject(conn, Close::plain(CLOSE_MESSAGE_TOO_BIG));
            return Flow::Continue;
        }
        let Some(mut live) = self.live.take() else {
            return Flow::End(End {
                members: Some(Close::plain(CLOSE_TRY_AGAIN_LATER)),
                joins: Some(Close::plain(CLOSE_TRY_AGAIN_LATER)),
                checkpoint: true,
                done: None,
            });
        };
        let pre_sv = live.doc.transact().state_vector();
        let handler = Arc::clone(&self.handler);
        let joined = tokio::task::spawn_blocking(move || {
            let outcome = apply_update(&mut live, handler.as_ref(), update);
            (live, outcome)
        })
        .await;
        let (live, outcome) = match joined {
            Ok((live, outcome)) => (Some(live), outcome),
            Err(_) => (None, Err(Failure::Panic)),
        };
        self.live = live;
        let applied = match outcome {
            Ok(applied) => applied,
            Err(failure) => {
                tracing::warn!(asset_id = %self.asset_id, failure = ?failure, "update refused");
                return self
                    .recover(conn, Close::coded(CLOSE_INVALID_FRAME), pre_sv)
                    .await;
            }
        };
        if applied.noop {
            self.ack(conn);
            return Flow::Continue;
        }
        let fresh: BTreeSet<Uuid> = applied
            .blobs
            .difference(&self.verified_blobs)
            .copied()
            .collect();
        if !fresh.is_empty() {
            // The check owns its inputs: a `&Room` held across the await would make the room future
            // !Send. A timeout is `Unavailable`, which is not a refusal of the content.
            let handler = Arc::clone(&self.handler);
            let org_id = self.org_id;
            let limit = self.shared.config.store_timeout;
            let ids = fresh.clone();
            let answer =
                tokio::time::timeout(
                    limit,
                    async move { handler.check_blobs(org_id, &ids).await },
                )
                .await;
            let checked = match answer {
                Ok(answer) => answer,
                Err(_) => Err(BlobCheckError::Unavailable),
            };
            match checked {
                Ok(()) => self.verified_blobs.extend(fresh),
                Err(BlobCheckError::NotInOrg) => {
                    return self
                        .recover(conn, Close::coded(CLOSE_INVALID_FRAME), pre_sv)
                        .await;
                }
                Err(BlobCheckError::Unavailable) => {
                    return self
                        .recover(conn, Close::plain(CLOSE_TRY_AGAIN_LATER), pre_sv)
                        .await;
                }
            }
        }
        for client in clients {
            self.bindings.entry(client).or_insert(user);
        }
        self.commit(conn, bytes, pre_sv).await
    }

    /// Closes the sender with `close`, then reloads the room so its document holds only what the
    /// store holds.
    async fn recover(&mut self, conn: Uuid, close: Close, pre_sv: StateVector) -> Flow {
        self.reject(conn, close);
        self.rebuild(pre_sv).await
    }

    /// True when no client the update writes has a clock gap against the room: its ranges joined
    /// with `[0, room clock)` must form one range from 0. yrs fills an internal gap with a Skip
    /// and integrates the rest, which a real client then shows with everything past the gap
    /// hidden, so the check runs before anything is applied.
    fn predecessors(&self, inserted: &IdSet) -> bool {
        let Some(doc) = self.doc() else {
            return false;
        };
        let known = doc.transact().state_vector();
        inserted.iter().all(|(client, ranges)| {
            let mut covered = known.get(client);
            ranges.iter().all(|range| {
                if range.start > covered {
                    return false;
                }
                covered = covered.max(range.end);
                true
            })
        })
    }

    /// True when every client the update writes past the room's state vector is unbound or bound to
    /// `user`. A client id is one user's, so another user's id cannot write new blocks.
    fn owns(&self, user: Uuid, inserted: &IdSet) -> bool {
        let Some(doc) = self.doc() else {
            return false;
        };
        let known = doc.transact().state_vector();
        inserted.iter().all(|(client, ranges)| {
            let held = known.get(client);
            let fresh = ranges.iter().any(|range| range.end > held);
            !fresh || self.bindings.get(client).is_none_or(|bound| *bound == user)
        })
    }

    /// The size rules of plan item 15: the estimate is refreshed by a full encode only when it is
    /// suspect. False when the update would add content past the document's cap.
    fn fits(&mut self, len: usize, adds_content: bool, max: usize) -> bool {
        if self.sizes.estimate > self.sizes.real.saturating_mul(2) {
            self.measure();
        }
        if self.sizes.estimate.saturating_add(len) > max
            && (self.sizes.real.saturating_add(MIB) < max || self.sizes.applied_since >= MIB)
        {
            self.measure();
        }
        !(adds_content && self.sizes.estimate.saturating_add(len) > max)
    }

    fn measure(&mut self) {
        if let Some(doc) = self.doc() {
            let real = doc::measure(doc);
            self.sizes = Sizes {
                estimate: real,
                real,
                applied_since: 0,
            };
        }
    }
}

/// Applies one update on a blocking thread and runs the handler over its changes. A change that
/// changes nothing is reported as `noop`, and the handler is not asked about it.
fn apply_update(
    live: &mut Live,
    handler: &dyn CrdtAssetHandler,
    update: Update,
) -> Result<Applied, Failure> {
    let before = live.doc.transact().state_vector();
    let mut recorder = ChangeRecorder::start(&live.doc, handler.roots());
    recorder
        .apply(&live.doc, update)
        .map_err(|_| Failure::Apply)?;
    let changes = recorder.finish();
    let after = live.doc.transact().state_vector();
    if before == after && changes.changed_roots.is_empty() && changes.new_roots.is_empty() {
        return Ok(Applied {
            noop: true,
            blobs: BTreeSet::new(),
        });
    }
    let blobs = handler
        .validate_changes(&live.doc, &changes, &mut *live.state)
        .map_err(|_| Failure::Violation)?;
    Ok(Applied { noop: false, blobs })
}
