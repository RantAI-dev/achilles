//! The update pipeline (W4-3 PR B, plan items 11 and 12): one frame from one member is checked in
//! order, applied on a blocking thread, its blobs verified, and then committed. A frame that fails
//! any step closes its sender, and the room is rebuilt from the store so no unstored change stays.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use achilles_crdt::{BlobCheckError, ChangeRecorder, CrdtAssetHandler};
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{ClientID, IdSet, ReadTxn, StateVector, Transact, Update};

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

/// What the blocking gate decided about one update, before it is applied or refused.
enum Gate {
    /// The bytes decode as an empty update: acknowledge and store nothing.
    Empty,
    /// The bytes do not decode, leave a clock gap, or write another user's client id.
    Invalid,
    /// The update would take the document past its cap.
    TooBig,
    /// The apply refused the update; the document may hold part of it and must be rebuilt.
    Refused(Failure),
    /// The update is applied: its blobs, and the client ids it writes above the room's clock.
    Applied {
        applied: Applied,
        fresh: Vec<ClientID>,
    },
}

impl Room {
    /// Handles one update frame from `conn`. The cheap checks run here, in order: the empty
    /// update by its bytes, the sender's role, the generation, the length. Only then does the
    /// update go to the blocking pool, where it is decoded and checked against the document.
    pub(crate) async fn on_update(&mut self, conn: Uuid, generation: i64, bytes: Vec<u8>) -> Flow {
        if bytes.as_slice() == Update::EMPTY_V1 {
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
        let Some(mut live) = self.live.take() else {
            return Flow::End(End {
                members: Some(Close::plain(CLOSE_TRY_AGAIN_LATER)),
                joins: Some(Close::plain(CLOSE_TRY_AGAIN_LATER)),
                checkpoint: true,
                done: None,
            });
        };
        let pre_sv = live.doc.transact().state_vector();
        let mut sizes = self.sizes;
        let bindings = self.bindings.clone();
        let max_document_bytes = limits.max_document_bytes;
        let handler = Arc::clone(&self.handler);
        let joined = tokio::task::spawn_blocking(move || {
            let gate = gate(
                &mut live,
                handler.as_ref(),
                &bindings,
                user,
                &mut sizes,
                max_document_bytes,
                &bytes,
            );
            (live, sizes, bytes, gate)
        })
        .await;
        let Ok((live, sizes, bytes, gate)) = joined else {
            return self
                .recover(conn, Close::coded(CLOSE_INVALID_FRAME), pre_sv)
                .await;
        };
        self.live = Some(live);
        self.sizes = sizes;
        let (applied, fresh_clients) = match gate {
            Gate::Empty => {
                self.ack(conn);
                return Flow::Continue;
            }
            Gate::Invalid => {
                self.reject(conn, Close::coded(CLOSE_INVALID_FRAME));
                return Flow::Continue;
            }
            Gate::TooBig => {
                self.reject(conn, Close::plain(CLOSE_MESSAGE_TOO_BIG));
                return Flow::Continue;
            }
            Gate::Refused(failure) => {
                tracing::warn!(asset_id = %self.asset_id, failure = ?failure, "update refused");
                return self
                    .recover(conn, Close::coded(CLOSE_INVALID_FRAME), pre_sv)
                    .await;
            }
            Gate::Applied { applied, fresh } => (applied, fresh),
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
        self.commit(conn, bytes, pre_sv, &fresh_clients).await
    }

    /// Closes the sender with `close`, then reloads the room so its document holds only what the
    /// store holds.
    async fn recover(&mut self, conn: Uuid, close: Close, pre_sv: StateVector) -> Flow {
        self.reject(conn, close);
        self.rebuild(pre_sv).await
    }
}

/// Decodes one update and runs every check that reads the document, on the blocking pool. Nothing
/// is applied unless the update passes: an empty, undecodable, gapped, foreign or oversized update
/// leaves the document untouched.
fn gate(
    live: &mut Live,
    handler: &dyn CrdtAssetHandler,
    bindings: &HashMap<ClientID, Uuid>,
    user: Uuid,
    sizes: &mut Sizes,
    max_document_bytes: usize,
    bytes: &[u8],
) -> Gate {
    let Ok(update) = Update::decode_v1(bytes) else {
        return Gate::Invalid;
    };
    if update.is_empty() {
        return Gate::Empty;
    }
    let known = live.doc.transact().state_vector();
    let inserted = update.insertions(true);
    if !predecessors(&known, &inserted) || !owns(bindings, &known, &inserted, user) {
        return Gate::Invalid;
    }
    let fresh: Vec<ClientID> = inserted
        .iter()
        .filter(|(client, ranges)| {
            let held = known.get(client);
            ranges.iter().any(|range| range.end > held)
        })
        .map(|(client, _)| *client)
        .collect();
    let adds_content = !update.insertions(false).is_empty();
    if !fits(sizes, bytes.len(), adds_content, max_document_bytes, || {
        doc::measure(&live.doc)
    }) {
        return Gate::TooBig;
    }
    match apply_update(live, handler, update) {
        Ok(applied) => Gate::Applied { applied, fresh },
        Err(failure) => Gate::Refused(failure),
    }
}

/// True when no client the update writes has a clock gap against the room: its ranges joined
/// with `[0, room clock)` must form one range from 0. yrs fills an internal gap with a Skip
/// and integrates the rest, which a real client then shows with everything past the gap
/// hidden, so the check runs before anything is applied.
fn predecessors(known: &StateVector, inserted: &IdSet) -> bool {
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
fn owns(
    bindings: &HashMap<ClientID, Uuid>,
    known: &StateVector,
    inserted: &IdSet,
    user: Uuid,
) -> bool {
    inserted.iter().all(|(client, ranges)| {
        let held = known.get(client);
        let fresh = ranges.iter().any(|range| range.end > held);
        !fresh || bindings.get(client).is_none_or(|bound| *bound == user)
    })
}

/// The size rules of plan item 11: the estimate is refreshed by a full encode only when it is
/// suspect. False when the update would add content past the document's cap.
fn fits(
    sizes: &mut Sizes,
    len: usize,
    adds_content: bool,
    max: usize,
    measure: impl Fn() -> usize,
) -> bool {
    if sizes.estimate > sizes.real.saturating_mul(2) {
        let real = measure();
        *sizes = Sizes {
            estimate: real,
            real,
            applied_since: 0,
        };
    }
    if sizes.estimate.saturating_add(len) > max
        && (sizes.real.saturating_add(MIB) < max || sizes.applied_since >= MIB)
    {
        let real = measure();
        *sizes = Sizes {
            estimate: real,
            real,
            applied_since: 0,
        };
    }
    !(adds_content && sizes.estimate.saturating_add(len) > max)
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
