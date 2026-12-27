//! The update pipeline (W4-3 PR B, plan items 11 and 12): one frame from one member is checked in
//! order, applied on a blocking thread, its blobs verified, and then committed. A frame that fails
//! any step closes its sender, and the room is rebuilt from the store so no unstored change stays.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use achilles_crdt::{
    BlobCheckError, ChangeRecorder, CrdtAssetHandler, HandlerViolation, WireUpdate,
};
use tokio::sync::OwnedSemaphorePermit;
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{ClientID, IdSet, ReadTxn, StateVector, Transact, Update};

use super::parked::SlotFor;
use super::{End, Flow, Live, PendingUpdate, Room, Sizes, doc};
use crate::access::DocRole;
use crate::protocol::{
    CLOSE_FORBIDDEN, CLOSE_INVALID_FRAME, CLOSE_MESSAGE_TOO_BIG, CLOSE_STALE_GENERATION,
    CLOSE_TOO_COSTLY, CLOSE_TRY_AGAIN_LATER, Close,
};

const MIB: usize = 1 << 20;

/// Why an apply did not take the update. The reason is logged, never sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Failure {
    /// yrs refused the update, or it leaves blocks waiting on predecessors.
    Apply,
    /// The handler refused the changes.
    Violation,
}

/// What an apply that took the update found.
struct Applied {
    /// The update changed nothing: it is acknowledged without a store write.
    noop: bool,
    /// The blob ids the changed content references.
    blobs: BTreeSet<Uuid>,
    /// The update carries a non-empty delete set.
    has_deletes: bool,
}

/// What the blocking gate decided about one update, before it is applied or refused.
enum Gate {
    /// The wire decoder or the handler check refused the bytes, the bytes do not decode for yrs,
    /// they leave a clock gap, or they write another user's client id. Nothing was applied, so
    /// the room is not rebuilt. The reason is logged, never sent.
    Invalid(String),
    /// The handler refused the work of the update. Nothing was applied, and the update is not
    /// invalid: its sender keeps its document.
    TooCostly,
    /// The update is heavy and got no slot. Nothing was applied, and it waits for one.
    Busy,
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
    /// Handles one update frame of a member. The cheap checks run here, in order: the empty
    /// update by its bytes, the sender's role, the generation, the length. Only then does the
    /// update go to the blocking pool, where it is decoded and checked against the document.
    /// The sender's turn ends with the apply, and on every return before it. `slot` is the one
    /// the room waited for, when this update did.
    pub(crate) async fn on_update(
        &mut self,
        update: PendingUpdate,
        slot: Option<OwnedSemaphorePermit>,
    ) -> Flow {
        let conn = update.conn;
        // No check of `update.deadline`: it ends a wait, and this one's turn has come.
        if update.bytes.as_slice() == Update::EMPTY_V1 {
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
        if update.generation != self.generation {
            self.reject(conn, Close::coded(CLOSE_STALE_GENERATION));
            return Flow::Continue;
        }
        let limits = self.handler.limits();
        if update.bytes.len() > limits.max_update_bytes {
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
        let handler = Arc::clone(&self.handler);
        let slot = SlotFor {
            held: slot,
            free: self
                .parked
                .is_empty()
                .then(|| Arc::clone(&self.shared.slots)),
        };
        let PendingUpdate {
            generation,
            bytes,
            turn,
            deadline,
            _permit: permit,
            ..
        } = update;
        let joined = tokio::task::spawn_blocking(move || {
            let gate = gate(
                &mut live,
                handler.as_ref(),
                &bindings,
                user,
                &mut sizes,
                &bytes,
                slot,
            );
            // Dropped here with the apply, before the blob check and the commit, unless the
            // update goes on waiting.
            let turn = matches!(gate, Gate::Busy).then_some(turn);
            (live, sizes, bytes, gate, turn)
        })
        .await;
        let Ok((live, sizes, bytes, gate, waiting)) = joined else {
            return self
                .recover(conn, Close::coded(CLOSE_INVALID_FRAME), pre_sv)
                .await;
        };
        self.live = Some(live);
        self.sizes = sizes;
        if let Some(turn) = waiting {
            self.park(PendingUpdate {
                conn,
                generation,
                bytes,
                turn,
                deadline,
                _permit: permit,
            });
            return Flow::Continue;
        }
        let (applied, fresh_clients) = match gate {
            Gate::Busy => return Flow::Continue,
            Gate::Invalid(reason) => {
                tracing::warn!(asset_id = %self.asset_id, reason, "update refused before its apply");
                self.reject(conn, Close::coded(CLOSE_INVALID_FRAME));
                return Flow::Continue;
            }
            Gate::TooCostly => {
                tracing::warn!(asset_id = %self.asset_id, "update refused as too costly");
                self.reject(conn, Close::coded(CLOSE_TOO_COSTLY));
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
            let asset_id = self.asset_id;
            let limit = self.shared.config.store_timeout;
            let ids = fresh.clone();
            let answer = tokio::time::timeout(limit, async move {
                handler.check_asset_blobs(org_id, asset_id, &ids).await
            })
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
        self.commit(conn, bytes, pre_sv, &fresh_clients, applied.has_deletes)
            .await
    }

    /// Closes the sender with `close`, then reloads the room so its document holds only what the
    /// store holds.
    async fn recover(&mut self, conn: Uuid, close: Close, pre_sv: StateVector) -> Flow {
        self.reject(conn, close);
        self.rebuild(pre_sv).await
    }
}

/// Decodes one update and runs every check that reads the document, on the blocking pool. The
/// wire decoder reads the bytes first, so a shape yrs would walk recursively (a deeply nested
/// `Any`) or read differently (info bit 4) never reaches yrs; the handler then checks the
/// decoded update against the document before anything is applied. Nothing is applied unless
/// the update passes: an undecodable, gapped, foreign or oversized update leaves the
/// document untouched.
fn gate(
    live: &mut Live,
    handler: &dyn CrdtAssetHandler,
    bindings: &HashMap<ClientID, Uuid>,
    user: Uuid,
    sizes: &mut Sizes,
    bytes: &[u8],
    slot: SlotFor,
) -> Gate {
    let wire = match WireUpdate::decode(bytes) {
        Ok(wire) => wire,
        Err(error) => return Gate::Invalid(error.to_string()),
    };
    let update = match Update::decode_v1(bytes) {
        Ok(update) => update,
        Err(error) => return Gate::Invalid(error.to_string()),
    };
    let known = live.doc.transact().state_vector();
    let inserted = update.insertions(true);
    if !predecessors(&known, &inserted) {
        return Gate::Invalid("clock gap".to_owned());
    }
    if !owns(bindings, &known, &inserted, user) {
        return Gate::Invalid("client id of another user".to_owned());
    }
    let fresh: Vec<ClientID> = past(&known, &inserted).collect();
    // What the room already holds adds nothing, such as an update sent again after a lost ACK.
    let adds_content = past(&known, &update.insertions(false)).next().is_some();
    let max = handler.limits().max_document_bytes;
    if !fits(sizes, bytes.len(), adds_content, max, || {
        doc::measure(&live.doc)
    }) {
        return Gate::TooBig;
    }
    let cost = match handler.check_update(&live.doc, &wire, &mut *live.state) {
        Ok(cost) => cost,
        Err(HandlerViolation::TooCostly) => return Gate::TooCostly,
        Err(violation) => return Gate::Invalid(format!("handler check: {violation:?}")),
    };
    // Held over the apply.
    let Ok(_slot) = slot.take(cost) else {
        return Gate::Busy;
    };
    match apply_update(live, handler, update) {
        Ok(applied) => Gate::Applied { applied, fresh },
        Err(failure) => Gate::Refused(failure),
    }
}

/// The clients of `inserted` with a clock the room does not have.
fn past<'a>(known: &'a StateVector, inserted: &'a IdSet) -> impl Iterator<Item = ClientID> + 'a {
    inserted
        .iter()
        .filter(|(client, ranges)| {
            let held = known.get(client);
            ranges.iter().any(|range| range.end > held)
        })
        .map(|(client, _)| *client)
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

/// The size rules of plan item 11, as amended: the estimate is refreshed by a full encode only
/// when it is suspect — past twice the real size, a megabyte of updates applied, or a delete
/// applied since the last encode (an edited-down document must not keep refusing inserts on
/// its stale estimate). False when the update would add content past the document's cap. An
/// update that adds no content never needs the size at all, so it never causes an encode.
fn fits(
    sizes: &mut Sizes,
    len: usize,
    adds_content: bool,
    max: usize,
    measure: impl Fn() -> usize,
) -> bool {
    if !adds_content {
        return true;
    }
    if sizes.estimate > sizes.real.saturating_mul(2) {
        let real = measure();
        *sizes = Sizes {
            estimate: real,
            real,
            applied_since: 0,
            deleted_since: false,
        };
    }
    if sizes.estimate.saturating_add(len) > max
        && (sizes.real.saturating_add(MIB) < max
            || sizes.applied_since >= MIB
            || sizes.deleted_since)
    {
        let real = measure();
        *sizes = Sizes {
            estimate: real,
            real,
            applied_since: 0,
            deleted_since: false,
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
    let has_deletes = !update.delete_set().is_empty();
    let before = live.doc.transact().state_vector();
    let mut recorder = ChangeRecorder::start(&live.doc, handler.roots());
    recorder
        .apply(&live.doc, update)
        .map_err(|_| Failure::Apply)?;
    let changes = recorder.finish();
    let after = live.doc.transact().state_vector();
    // A no-op only when nothing at all changed: a delete inside a paragraph leaves the state
    // vector and the roots untouched while the nested branch and the delete set change.
    if before == after
        && changes.changed_roots.is_empty()
        && changes.new_roots.is_empty()
        && changes.changed.is_empty()
        && changes.deleted.is_empty()
    {
        return Ok(Applied {
            noop: true,
            blobs: BTreeSet::new(),
            has_deletes,
        });
    }
    let blobs = handler
        .validate_changes(&live.doc, &changes, &mut *live.state)
        .map_err(|_| Failure::Violation)?;
    Ok(Applied {
        noop: false,
        blobs,
        has_deletes,
    })
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use yrs::updates::decoder::Decode;
    use yrs::{Doc, ReadTxn, StateVector, Text, Transact, Update};

    use super::{Sizes, fits, past};

    fn sizes(estimate: usize, real: usize, applied_since: usize, deleted_since: bool) -> Sizes {
        Sizes {
            estimate,
            real,
            applied_since,
            deleted_since,
        }
    }

    #[test]
    fn typing_near_the_cap_does_not_reencode_on_every_update() {
        let calls = Cell::new(0_usize);
        let mut sizes = sizes(9900, 9900, 0, false);
        let accepted = fits(&mut sizes, 200, true, 10_000, || {
            calls.set(calls.get() + 1);
            5000
        });
        assert!(!accepted, "the estimate itself is past the cap");
        assert_eq!(calls.get(), 0, "no encode happens for the refusal");
        // A megabyte of further applied updates makes the estimate suspect: one encode, after
        // which the true size fits again.
        sizes.applied_since = 1 << 20;
        let accepted = fits(&mut sizes, 200, true, 10_000, || {
            calls.set(calls.get() + 1);
            5000
        });
        assert!(accepted);
        assert_eq!(calls.get(), 1, "exactly one encode for the megabyte");
        assert_eq!(sizes.estimate, 5000);
        // Near the cap again, with neither a delete nor a megabyte applied: refused from the
        // estimate alone, still without an encode.
        sizes.estimate = 9900;
        let accepted = fits(&mut sizes, 200, true, 10_000, || {
            calls.set(calls.get() + 1);
            5000
        });
        assert!(!accepted);
        assert_eq!(
            calls.get(),
            1,
            "typing near the cap never re-encodes per update"
        );
    }

    #[test]
    fn a_delete_since_the_last_encode_reencodes_before_refusing_an_insert() {
        let calls = Cell::new(0_usize);
        let mut sizes = sizes(9900, 9900, 0, true);
        let accepted = fits(&mut sizes, 200, true, 10_000, || {
            calls.set(calls.get() + 1);
            100
        });
        assert!(accepted, "the edited-down document takes the insert");
        assert_eq!(calls.get(), 1);
        assert!(!sizes.deleted_since, "the encode clears the suspicion");
        assert_eq!(sizes.estimate, 100);
    }

    #[test]
    fn an_update_that_adds_no_content_never_reencodes() {
        let calls = Cell::new(0_usize);
        // Past twice the real size and a megabyte applied: both would re-encode for an insert.
        let mut sizes = sizes(20_000, 5_000, 1 << 20, true);
        let accepted = fits(&mut sizes, 200, false, 10_000, || {
            calls.set(calls.get() + 1);
            100
        });
        assert!(accepted);
        assert_eq!(calls.get(), 0, "no encode happens for a non-adding update");
        assert_eq!(sizes.estimate, 20_000, "the estimate is untouched");
    }

    #[test]
    #[allow(clippy::expect_used, reason = "tests")]
    fn an_update_the_room_already_holds_adds_no_content() {
        let writer = Doc::with_client_id(1);
        let text = writer.get_or_insert_text("body");
        let update = |from: &StateVector| {
            let bytes = writer.transact().encode_state_as_update_v1(from);
            Update::decode_v1(&bytes)
                .expect("decodes")
                .insertions(false)
        };
        text.insert(&mut writer.transact_mut(), 0, "one");
        let first = update(&StateVector::default());
        let known = writer.transact().state_vector();
        assert!(past(&StateVector::default(), &first).next().is_some());
        assert!(past(&known, &first).next().is_none());

        // Half of it is new: that is content.
        text.insert(&mut writer.transact_mut(), 3, " two");
        assert!(
            past(&known, &update(&StateVector::default()))
                .next()
                .is_some()
        );
    }

    #[test]
    fn a_delete_only_update_is_never_refused_by_the_cap() {
        let calls = Cell::new(0_usize);
        let mut sizes = sizes(20_000, 20_000, 0, false);
        let accepted = fits(&mut sizes, 200, false, 10_000, || {
            calls.set(calls.get() + 1);
            20_000
        });
        assert!(accepted);
        assert_eq!(calls.get(), 0);
    }
}
