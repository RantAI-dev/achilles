//! Revalidation (W4-3 PR B, plan items 17 and 18). Each member's access is checked again on an
//! interval, and on a recheck. The checks run in a spawned task, at most eight at a time, and
//! only their results come back to the actor: updates keep flowing while a check hangs. At most
//! one round is in flight per room; a recheck asked for meanwhile merges into one next round,
//! and its `done` fires only after that next round has been applied. Each check is bounded by
//! the store timeout, so a slow access service cannot hold the room for long.

use std::collections::BTreeSet;
use std::future::poll_fn;
use std::sync::Arc;
use std::task::Poll;
use std::time::Duration;

use achilles_auth::SessionContext;
use tokio::sync::oneshot;
use uuid::Uuid;

use super::{Checked, Room};
use crate::access::{AccessCheck, AccessError, DocRole};
use crate::protocol::{CLOSE_FORBIDDEN, Close};
use crate::transport::BoxFuture;

/// Checks of one room in flight at once.
const CONCURRENT_CHECKS: usize = 8;

/// Which members a round covers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Targets {
    All,
    One(Uuid),
    Many(BTreeSet<Uuid>),
}

impl Targets {
    fn merge(self, other: Targets) -> Targets {
        match (self, other) {
            (Targets::All, _) | (_, Targets::All) => Targets::All,
            (Targets::One(left), Targets::One(right)) if left == right => Targets::One(left),
            (Targets::One(user), Targets::Many(mut set))
            | (Targets::Many(mut set), Targets::One(user)) => {
                set.insert(user);
                Targets::Many(set)
            }
            (Targets::Many(mut left), Targets::Many(right)) => {
                left.extend(right);
                Targets::Many(left)
            }
            (Targets::One(left), Targets::One(right)) => {
                Targets::Many(BTreeSet::from([left, right]))
            }
        }
    }
}

/// A recheck that arrived while a round was in flight: one next round, started when the
/// current one is applied. Its dones fire after that next round, never after the current one.
pub(crate) struct PendingRecheck {
    targets: Targets,
    dones: Vec<oneshot::Sender<()>>,
}

impl Room {
    /// Starts a round for a tick of the interval. A round already in flight keeps running; the
    /// tick merges into the next round instead of queueing a second one.
    pub(crate) async fn start_revalidation(&mut self) {
        if self.members.is_empty() {
            return;
        }
        if self.check_handle.is_some() {
            self.merge_pending(Targets::All, None);
        } else if self.start_round(Targets::All, Vec::new()) {
            // One scheduling turn so a round that answers at once is applied before the next
            // queued frame: the interval is due, so its result belongs ahead of that frame. A
            // hanging check parks its own task and frames flow on without waiting.
            tokio::task::yield_now().await;
        }
    }

    /// Asks for a round covering `user` (every member for `None`). `done` fires after a round
    /// that started at or after this call has been applied, or when the room ends.
    pub(crate) async fn start_checks(&mut self, user: Option<Uuid>, done: oneshot::Sender<()>) {
        let targets = match user {
            Some(user) => Targets::One(user),
            None => Targets::All,
        };
        if self.check_handle.is_some() {
            self.merge_pending(targets, Some(done));
        } else {
            self.start_round(targets, vec![done]);
        }
    }

    fn merge_pending(&mut self, targets: Targets, done: Option<oneshot::Sender<()>>) {
        match &mut self.pending_recheck {
            Some(pending) => {
                pending.targets =
                    std::mem::replace(&mut pending.targets, Targets::All).merge(targets);
                if let Some(done) = done {
                    pending.dones.push(done);
                }
            }
            None => {
                self.pending_recheck = Some(PendingRecheck {
                    targets,
                    dones: done.into_iter().collect(),
                });
            }
        }
    }

    /// Spawns the checks for one round; true when a task was spawned. An empty round completes
    /// at once: its dones fire now.
    fn start_round(&mut self, targets: Targets, dones: Vec<oneshot::Sender<()>>) -> bool {
        let members = self.round_targets(&targets);
        if members.is_empty() {
            for done in dones {
                let _ = done.send(());
            }
            return false;
        }
        self.round_dones = dones;
        let access = Arc::clone(&self.shared.access);
        let limit = self.shared.config.store_timeout;
        let asset_id = self.asset_id;
        let tx = self.check_tx.clone();
        self.check_handle = Some(tokio::spawn(async move {
            let results = run_checks(access, asset_id, limit, members).await;
            let _ = tx.send(results);
        }));
        true
    }

    fn round_targets(&self, targets: &Targets) -> Vec<(Uuid, SessionContext)> {
        match targets {
            Targets::All => self.members.sessions(None),
            Targets::One(user) => self.members.sessions(Some(*user)),
            Targets::Many(users) => self
                .members
                .sessions(None)
                .into_iter()
                .filter(|(_, session)| users.contains(&session.user_id))
                .collect(),
        }
    }

    /// The round in flight ended without putting answers on the channel (its task panicked):
    /// applying no answers counts every member as unavailable, which keeps its access; the
    /// waiters fire and the next round can start.
    pub(crate) async fn on_round_lost(&mut self) {
        self.on_checks(Vec::new()).await;
    }

    /// The round task has ended, however it ended. Answers it sent before ending are applied
    /// here: the channel can already hold them while the actor's `check_rx.recv()` was still
    /// pending when the select polled it, and taking such a round for lost would leave the
    /// answers queued to be read as the next round's, shifting every later round by one.
    /// Only a round that answered nothing is lost.
    pub(crate) async fn on_round_ended(&mut self) {
        match self.check_rx.try_recv() {
            Ok(results) => self.on_checks(results).await,
            Err(_) => self.on_round_lost().await,
        }
    }

    /// Applies one round's answers, fires its dones, and starts the merged next round if a
    /// recheck arrived meanwhile.
    pub(crate) async fn on_checks(&mut self, results: Vec<Checked>) {
        self.apply_checks(results);
        self.check_handle.take();
        self.fire_round_done();
        if let Some(pending) = self.pending_recheck.take() {
            self.start_round(pending.targets, pending.dones);
        }
    }

    /// Fires the dones of the round in flight and of the merged next round. Called when the
    /// room ends, so a waiting recheck never waits forever.
    pub(crate) fn fire_checks_done(&mut self) {
        self.fire_round_done();
        if let Some(pending) = self.pending_recheck.take() {
            for done in pending.dones {
                let _ = done.send(());
            }
        }
    }

    fn fire_round_done(&mut self) {
        for done in self.round_dones.drain(..) {
            let _ = done.send(());
        }
    }

    /// Applies a round's answers. A member whose access is gone, moved to another org, or dropped
    /// from editor is closed 4403; a member whose check was unavailable keeps its access.
    pub(crate) fn apply_checks(&mut self, results: Vec<Checked>) {
        let mut forbidden = Vec::new();
        for (conn, answer) in results {
            let org_id = self.org_id;
            let Some(member) = self.members.get_mut(&conn) else {
                continue;
            };
            match answer {
                Err(_) => {}
                Ok(None) => forbidden.push(conn),
                Ok(Some(access)) => {
                    if access.org_id != org_id
                        || (member.role == DocRole::Editor && access.role < DocRole::Editor)
                    {
                        forbidden.push(conn);
                    } else {
                        member.role = access.role;
                        member.display_name = access.display_name;
                    }
                }
            }
        }
        self.close_conns(forbidden, Close::coded(CLOSE_FORBIDDEN));
    }
}

/// Runs one round's checks, at most [`CONCURRENT_CHECKS`] in flight, and collects the answers.
async fn run_checks(
    access: Arc<dyn AccessCheck>,
    asset_id: Uuid,
    limit: Duration,
    targets: Vec<(Uuid, SessionContext)>,
) -> Vec<Checked> {
    let mut results = Vec::with_capacity(targets.len());
    for chunk in targets.chunks(CONCURRENT_CHECKS) {
        let checks: Vec<BoxFuture<'static, Checked>> = chunk
            .iter()
            .map(|(conn, session)| {
                check_one(Arc::clone(&access), *conn, session.clone(), asset_id, limit)
            })
            .collect();
        results.extend(join_all(checks).await);
    }
    results
}

/// One member's access check. A check that does not answer within `limit` is unavailable, which
/// keeps the member: a slow access service must not close every socket of the room.
fn check_one(
    access: Arc<dyn AccessCheck>,
    conn: Uuid,
    session: SessionContext,
    asset_id: Uuid,
    limit: Duration,
) -> BoxFuture<'static, Checked> {
    Box::pin(async move {
        let answer = match tokio::time::timeout(limit, access.document(&session, asset_id)).await {
            Ok(answer) => answer,
            Err(_) => Err(AccessError::Unavailable),
        };
        (conn, answer)
    })
}

/// Polls every check to completion and returns the answers in order. Stands in for `join_all`,
/// which the crate does not depend on.
async fn join_all(checks: Vec<BoxFuture<'static, Checked>>) -> Vec<Checked> {
    let mut slots: Vec<(Option<BoxFuture<'static, Checked>>, Option<Checked>)> = checks
        .into_iter()
        .map(|check| (Some(check), None))
        .collect();
    poll_fn(|cx| {
        let mut pending = false;
        for (check, answer) in &mut slots {
            if let Some(future) = check.as_mut() {
                match future.as_mut().poll(cx) {
                    Poll::Ready(value) => {
                        *answer = Some(value);
                        *check = None;
                    }
                    Poll::Pending => pending = true,
                }
            }
        }
        if pending {
            Poll::Pending
        } else {
            Poll::Ready(())
        }
    })
    .await;
    slots.into_iter().filter_map(|(_, answer)| answer).collect()
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::unimplemented,
    clippy::indexing_slicing,
    reason = "tests"
)]
mod tests {
    use std::any::Any;
    use std::collections::HashMap;
    use std::sync::Mutex;

    use achilles_auth::OrgRole;
    use achilles_crdt::{
        BlobCheckError, Changes, CompactOutcome, CompactionExtractor, CrdtAssetHandler, CrdtError,
        DocState, ExtractError, ExtractedContent, HandlerLimits, HandlerViolation, RootKind,
        UpdateAck, WireUpdate,
    };
    use tokio::sync::{Semaphore, watch};
    use yrs::Doc;

    use super::*;
    use crate::access::DocumentAccess;
    use crate::checkpoint::Checkpoints;
    use crate::config::CollabConfig;
    use crate::manager::Shared;
    use crate::outbox::Outbox;
    use crate::room::Sizes;
    use crate::room::members::{Member, Members};
    use crate::rooms::{Caps, Rooms};
    use crate::store::RoomStore;
    use crate::strikes::Strikes;
    use crate::transport::DocOutbound;

    /// Never called: `on_round_ended` applies queued answers without touching the store.
    struct StubStore;

    impl RoomStore for StubStore {
        fn load_state(
            &self,
            _org_id: Uuid,
            _asset_id: Uuid,
        ) -> BoxFuture<'_, Result<DocState, CrdtError>> {
            Box::pin(async { Err(CrdtError::AssetNotFound) })
        }

        fn append_updates<'a>(
            &'a self,
            _org_id: Uuid,
            _asset_id: Uuid,
            _expected_generation: i64,
            _updates: &'a [&'a [u8]],
        ) -> BoxFuture<'a, Result<UpdateAck, CrdtError>> {
            Box::pin(async { Err(CrdtError::AssetNotFound) })
        }

        fn checkpoint(&self, _asset_id: Uuid) -> BoxFuture<'_, Result<CompactOutcome, CrdtError>> {
            Box::pin(async { Err(CrdtError::AssetNotFound) })
        }
    }

    /// Never called: the test queues the round's answers itself.
    struct StubAccess;

    impl AccessCheck for StubAccess {
        fn document<'a>(
            &'a self,
            _session: &'a SessionContext,
            _asset_id: Uuid,
        ) -> BoxFuture<'a, Result<Option<DocumentAccess>, AccessError>> {
            Box::pin(async { Ok(None) })
        }
    }

    /// Never called: the room holds no live document in this test.
    struct StubHandler;

    impl CompactionExtractor for StubHandler {
        fn kind(&self) -> achilles_core::asset_kind::AssetKind {
            unimplemented!("the handler is never called")
        }

        fn extract(&self, _doc: &Doc) -> Result<ExtractedContent, ExtractError> {
            unimplemented!("the handler is never called")
        }
    }

    impl CrdtAssetHandler for StubHandler {
        fn limits(&self) -> HandlerLimits {
            unimplemented!("the handler is never called")
        }

        fn roots(&self) -> &'static [(&'static str, RootKind)] {
            unimplemented!("the handler is never called")
        }

        fn room_state(&self, _doc: &Doc) -> Box<dyn Any + Send> {
            unimplemented!("the handler is never called")
        }

        fn check_update(
            &self,
            _doc: &Doc,
            _update: &WireUpdate,
            _state: &mut (dyn Any + Send),
        ) -> Result<(), HandlerViolation> {
            unimplemented!("the handler is never called")
        }

        fn validate_changes(
            &self,
            _doc: &Doc,
            _changes: &Changes,
            _state: &mut (dyn Any + Send),
        ) -> Result<BTreeSet<Uuid>, HandlerViolation> {
            unimplemented!("the handler is never called")
        }

        fn check_blobs<'a>(
            &'a self,
            _org_id: Uuid,
            _ids: &'a BTreeSet<Uuid>,
        ) -> BoxFuture<'a, Result<(), BlobCheckError>> {
            Box::pin(async move { unimplemented!("the handler is never called") })
        }
    }

    #[tokio::test]
    async fn a_finished_rounds_queued_answers_are_applied_not_taken_for_lost() {
        let org_id = Uuid::now_v7();
        let asset_id = Uuid::now_v7();
        let conn = Uuid::now_v7();
        let user_id = Uuid::now_v7();
        let session = SessionContext {
            session_id: Uuid::now_v7(),
            user_id,
            org_id,
            org_role: OrgRole::Member,
        };
        let store: Arc<dyn RoomStore> = Arc::new(StubStore);
        let shared = Arc::new(Shared {
            config: CollabConfig::default(),
            checkpoints: Checkpoints::new(Arc::clone(&store), 1, Duration::from_secs(1)),
            store,
            access: Arc::new(StubAccess),
            handlers: HashMap::new(),
            rooms: Mutex::new(Rooms::default()),
            strikes: Mutex::new(Strikes::new(
                3,
                Duration::from_secs(60),
                Duration::from_secs(60),
            )),
            loads: Arc::new(Semaphore::new(1)),
            caps: Caps {
                max_rooms: 0,
                byte_cap: 0,
                org_cap: 0,
            },
            access_epoch: std::sync::atomic::AtomicU64::new(0),
            #[cfg(feature = "test-support")]
            serve_pause: Mutex::new(None),
            #[cfg(feature = "test-support")]
            join_pause: Mutex::new(None),
        });
        let outbox = Outbox::new(1024);
        let (check_tx, check_rx) = tokio::sync::mpsc::unbounded_channel();
        let (done_tx, mut done_rx) = oneshot::channel();
        let mut room = Room {
            shared,
            asset_id,
            org_id,
            room_id: 1,
            handler: Arc::new(StubHandler),
            live: None,
            generation: 1,
            last_seq: 0,
            members: Members::default(),
            bindings: HashMap::new(),
            verified_blobs: BTreeSet::new(),
            sizes: Sizes::default(),
            consecutive_failures: 0,
            grace_due: None,
            check_tx: check_tx.clone(),
            check_rx,
            check_handle: None,
            round_dones: vec![done_tx],
            pending_recheck: None,
        };
        let (_, session_rx) = watch::channel(session);
        room.members.insert(
            conn,
            Member {
                conn,
                user_id,
                role: DocRole::Editor,
                display_name: "Ada".to_owned(),
                session: session_rx,
                outbox: Arc::clone(&outbox),
                joined_seq: 0,
                awareness: None,
                awareness_seq: 0,
                awareness_pending: false,
                ever_aware: false,
            },
        );
        // The round task answers (the member is revoked) and ends before the actor looks.
        room.check_handle = Some(tokio::spawn(async move {
            let _ = check_tx.send(vec![(conn, Ok(None))]);
        }));
        if let Some(handle) = room.check_handle.as_mut() {
            let _ = handle.await;
        }
        room.on_round_ended().await;
        assert!(
            room.members.get(&conn).is_none(),
            "the revoked member was closed out by the finished round's answers"
        );
        assert!(
            matches!(outbox.pop(), Some(DocOutbound::Binary(_))),
            "its ERROR frame is queued ahead of the close"
        );
        assert!(matches!(
            outbox.pop(),
            Some(DocOutbound::Close {
                code: CLOSE_FORBIDDEN,
                ..
            })
        ));
        done_rx.try_recv().expect("the round's waiter fired");
        assert!(room.check_handle.is_none(), "the next round can start");
    }
}
