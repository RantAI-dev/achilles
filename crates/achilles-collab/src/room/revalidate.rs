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
use tokio::sync::{Semaphore, oneshot};
use uuid::Uuid;

use super::{Checked, Room};
use crate::access::{AccessCheck, AccessError, DocRole};
use crate::outbox::PushError;
use crate::protocol::{CLOSE_FORBIDDEN, CLOSE_TRY_AGAIN_LATER, Close, encode_role_frame};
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
    dones: Vec<oneshot::Sender<bool>>,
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
    pub(crate) async fn start_checks(&mut self, user: Option<Uuid>, done: oneshot::Sender<bool>) {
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

    fn merge_pending(&mut self, targets: Targets, done: Option<oneshot::Sender<bool>>) {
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
    fn start_round(&mut self, targets: Targets, dones: Vec<oneshot::Sender<bool>>) -> bool {
        let members = self.round_targets(&targets);
        if members.is_empty() {
            for done in dones {
                let _ = done.send(true);
            }
            return false;
        }
        self.round_dones = dones;
        let access = Arc::clone(&self.shared.access);
        let checks = Arc::clone(&self.shared.checks);
        let limit = self.shared.config.store_timeout;
        let asset_id = self.asset_id;
        let tx = self.check_tx.clone();
        self.check_handle = Some(tokio::spawn(async move {
            let results = run_checks(access, checks, asset_id, limit, members).await;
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
    /// no member is closed; the waiters learn that the round did not finish, and the next
    /// round can start.
    pub(crate) async fn on_round_lost(&mut self) {
        self.finish_round(false);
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
        let finished = self.apply_checks(results);
        self.finish_round(finished);
    }

    /// Ends the round in flight: its waiters learn whether it finished, and a recheck
    /// that merged meanwhile starts the next round.
    fn finish_round(&mut self, finished: bool) {
        self.check_handle.take();
        self.fire_round_done(finished);
        if let Some(pending) = self.pending_recheck.take() {
            self.start_round(pending.targets, pending.dones);
        }
    }

    /// Fires the dones of the round in flight and of the merged next round. Called when the
    /// room ends, so a waiting recheck never waits forever.
    pub(crate) fn fire_checks_done(&mut self) {
        self.fire_round_done(true);
        if let Some(pending) = self.pending_recheck.take() {
            for done in pending.dones {
                let _ = done.send(true);
            }
        }
    }

    fn fire_round_done(&mut self, finished: bool) {
        for done in self.round_dones.drain(..) {
            let _ = done.send(finished);
        }
    }

    /// Applies a round's answers. A member whose access is gone, moved to another org, or dropped
    /// from editor is closed 4403; any other change of role is applied in place and told to the
    /// member. A member whose check was unavailable keeps its access.
    /// Returns whether every member still present got an answer: an unavailable check
    /// says no, a member who left meanwhile says nothing.
    pub(crate) fn apply_checks(&mut self, results: Vec<Checked>) -> bool {
        let mut forbidden = Vec::new();
        let mut overflow = Vec::new();
        let mut finished = true;
        for (conn, answer) in results {
            let org_id = self.org_id;
            let Some(member) = self.members.get_mut(&conn) else {
                continue;
            };
            match answer {
                Err(_) => finished = false,
                Ok(None) => forbidden.push(conn),
                Ok(Some(access)) => {
                    if access.org_id != org_id
                        || (member.role == DocRole::Editor && access.role < DocRole::Editor)
                    {
                        forbidden.push(conn);
                    } else {
                        member.display_name = access.display_name;
                        if member.role != access.role {
                            member.role = access.role;
                            let frame = encode_role_frame(access.role).into();
                            if let Err(PushError::Full) = member.outbox.push(frame) {
                                overflow.push(conn);
                            }
                        }
                    }
                }
            }
        }
        self.close_conns(forbidden, Close::coded(CLOSE_FORBIDDEN));
        // A member that missed its new role joins again and gets it with its SYNC.
        self.close_conns(overflow, Close::plain(CLOSE_TRY_AGAIN_LATER));
        finished
    }
}

/// Runs one round's checks, at most [`CONCURRENT_CHECKS`] in flight per round and at
/// most the shared semaphore's permits across the process, and collects the answers.
async fn run_checks(
    access: Arc<dyn AccessCheck>,
    checks: Arc<Semaphore>,
    asset_id: Uuid,
    limit: Duration,
    targets: Vec<(Uuid, SessionContext)>,
) -> Vec<Checked> {
    let mut results = Vec::with_capacity(targets.len());
    for chunk in targets.chunks(CONCURRENT_CHECKS) {
        let checks: Vec<BoxFuture<'static, Checked>> = chunk
            .iter()
            .map(|(conn, session)| {
                check_one(
                    Arc::clone(&access),
                    Arc::clone(&checks),
                    *conn,
                    session.clone(),
                    asset_id,
                    limit,
                )
            })
            .collect();
        results.extend(join_all(checks).await);
    }
    results
}

/// One member's access check. A permit is taken before the timeout starts, so the
/// process-wide bound counts checks in flight, not checks past their wait. A check
/// that does not answer within `limit` is unavailable, which keeps the member: a slow
/// access service must not close every socket of the room.
fn check_one(
    access: Arc<dyn AccessCheck>,
    checks: Arc<Semaphore>,
    conn: Uuid,
    session: SessionContext,
    asset_id: Uuid,
    limit: Duration,
) -> BoxFuture<'static, Checked> {
    Box::pin(async move {
        let _permit = match checks.acquire().await {
            Ok(permit) => permit,
            Err(_) => return (conn, Err(AccessError::Unavailable)),
        };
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
    use std::sync::atomic::Ordering;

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
    use crate::protocol::TAG_ROLE;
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
        ) -> Result<u64, HandlerViolation> {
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

    /// A room with one editor member and one round waiter, for the finished tests.
    fn room_with_member() -> (
        Room,
        Uuid,
        Arc<Outbox>,
        oneshot::Receiver<bool>,
        tokio::sync::mpsc::UnboundedSender<Vec<Checked>>,
    ) {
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
            checks: Arc::new(Semaphore::new(1)),
            lingering: achilles_realtime::linger::LingerPlaces::new(1),
            caps: Caps {
                max_rooms: 0,
                max_rooms_per_org: 0,
                byte_cap: 0,
                org_cap: 0,
            },
            lanes: crate::lanes::Lanes::default(),
            slots: Arc::new(Semaphore::new(1)),
            access_epoch: std::sync::atomic::AtomicU64::new(0),
            #[cfg(feature = "test-support")]
            serve_pause: Mutex::new(None),
            #[cfg(feature = "test-support")]
            join_pause: Mutex::new(None),
        });
        let outbox = Outbox::new(1024);
        let (check_tx, check_rx) = tokio::sync::mpsc::unbounded_channel();
        let (done_tx, done_rx) = oneshot::channel();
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
            parked: crate::room::Parked::default(),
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
        (room, conn, outbox, done_rx, check_tx)
    }

    #[tokio::test]
    async fn a_finished_rounds_queued_answers_are_applied_not_taken_for_lost() {
        let (mut room, conn, outbox, mut done_rx, check_tx) = room_with_member();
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

    #[tokio::test]
    async fn an_unavailable_answer_keeps_the_member_and_says_unfinished() {
        let (mut room, conn, _outbox, mut done_rx, _check_tx) = room_with_member();
        room.on_checks(vec![(conn, Err(AccessError::Unavailable))])
            .await;
        assert!(
            room.members.get(&conn).is_some(),
            "an unavailable check never closes anyone"
        );
        assert!(
            !done_rx.try_recv().expect("the waiter fired"),
            "the round did not finish"
        );
    }

    #[tokio::test]
    async fn an_answer_for_a_member_who_left_says_finished() {
        let (mut room, conn, _outbox, mut done_rx, _check_tx) = room_with_member();
        room.on_checks(vec![(Uuid::now_v7(), Err(AccessError::Unavailable))])
            .await;
        assert!(
            room.members.get(&conn).is_some(),
            "the present member is untouched"
        );
        assert!(
            done_rx.try_recv().expect("the waiter fired"),
            "a member who left says yes"
        );
    }

    #[tokio::test]
    async fn a_lost_round_says_unfinished_and_keeps_the_member() {
        let (mut room, conn, _outbox, mut done_rx, _check_tx) = room_with_member();
        room.on_round_lost().await;
        assert!(
            room.members.get(&conn).is_some(),
            "a lost round closes nobody"
        );
        assert!(
            !done_rx.try_recv().expect("the waiter fired"),
            "a panicked or vanished round did not finish"
        );
    }

    /// Applies one answer that gives the member `role`.
    fn answer(room: &mut Room, conn: Uuid, role: DocRole) {
        let access = DocumentAccess {
            org_id: room.org_id,
            kind: achilles_core::asset_kind::AssetKind::Doc,
            role,
            display_name: "Ada".to_owned(),
        };
        room.apply_checks(vec![(conn, Ok(Some(access)))]);
    }

    #[tokio::test]
    async fn a_role_changed_in_place_is_told_to_that_member_once() {
        for (held, given, byte) in [
            (DocRole::Viewer, DocRole::Editor, 2),
            (DocRole::Commenter, DocRole::Editor, 2),
            (DocRole::Viewer, DocRole::Commenter, 1),
            (DocRole::Commenter, DocRole::Viewer, 0),
        ] {
            let (mut room, conn, outbox, _done_rx, _check_tx) = room_with_member();
            room.members.get_mut(&conn).unwrap().role = held;
            answer(&mut room, conn, given);
            answer(&mut room, conn, given);
            assert_eq!(room.members.get(&conn).unwrap().role, given);
            assert_eq!(
                outbox.pop(),
                Some(DocOutbound::Binary(vec![TAG_ROLE, byte].into())),
                "{held:?} to {given:?}"
            );
            assert_eq!(outbox.pop(), None, "the same role again says nothing");
        }
    }

    #[tokio::test]
    async fn an_editor_lowered_right_after_a_raise_gets_only_the_close() {
        let (mut room, conn, outbox, _done_rx, _check_tx) = room_with_member();
        room.members.get_mut(&conn).unwrap().role = DocRole::Viewer;
        answer(&mut room, conn, DocRole::Editor);
        answer(&mut room, conn, DocRole::Viewer);
        assert!(room.members.get(&conn).is_none());
        let error = crate::protocol::encode_server_frame(&crate::protocol::ServerFrame::Error {
            code: "permission_denied".to_owned(),
        });
        assert_eq!(outbox.pop(), Some(DocOutbound::Binary(error.into())));
        assert!(matches!(
            outbox.pop(),
            Some(DocOutbound::Close {
                code: CLOSE_FORBIDDEN,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn a_member_whose_queue_cannot_take_its_new_role_joins_again() {
        let (mut room, conn, outbox, _done_rx, _check_tx) = room_with_member();
        room.members.get_mut(&conn).unwrap().role = DocRole::Viewer;
        outbox.push(vec![0; 1024].into()).unwrap();
        answer(&mut room, conn, DocRole::Editor);
        assert!(room.members.get(&conn).is_none());
        assert!(matches!(
            outbox.pop(),
            Some(DocOutbound::Close {
                code: CLOSE_TRY_AGAIN_LATER,
                ..
            })
        ));
    }

    /// Records concurrency and holds every check on a gate until the test opens it.
    struct CountingAccess {
        entered: Arc<std::sync::atomic::AtomicUsize>,
        entered_tx: watch::Sender<usize>,
        current: Arc<std::sync::atomic::AtomicUsize>,
        max: Arc<std::sync::atomic::AtomicUsize>,
        gate: watch::Sender<bool>,
    }

    impl AccessCheck for CountingAccess {
        fn document<'a>(
            &'a self,
            _session: &'a SessionContext,
            _asset_id: Uuid,
        ) -> BoxFuture<'a, Result<Option<DocumentAccess>, AccessError>> {
            Box::pin(async move {
                let n = self.entered.fetch_add(1, Ordering::SeqCst) + 1;
                let _ = self.entered_tx.send(n);
                let now = self.current.fetch_add(1, Ordering::SeqCst) + 1;
                self.max.fetch_max(now, Ordering::SeqCst);
                let mut gate = self.gate.subscribe();
                let _ = gate.wait_for(|open| *open).await;
                self.current.fetch_sub(1, Ordering::SeqCst);
                Ok(None)
            })
        }
    }

    #[tokio::test]
    async fn access_checks_across_rounds_never_exceed_the_shared_permits() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let entered = Arc::new(AtomicUsize::new(0));
        let current = Arc::new(AtomicUsize::new(0));
        let max = Arc::new(AtomicUsize::new(0));
        let (gate_tx, _gate_rx) = watch::channel(false);
        let (entered_tx, mut entered_rx) = watch::channel(0_usize);
        let access: Arc<dyn AccessCheck> = Arc::new(CountingAccess {
            entered: Arc::clone(&entered),
            entered_tx,
            current: Arc::clone(&current),
            max: Arc::clone(&max),
            gate: gate_tx.clone(),
        });
        let checks = Arc::new(Semaphore::new(4));
        let asset_id = Uuid::now_v7();
        let mut handles = Vec::new();
        for _room in 0..6 {
            let members: Vec<(Uuid, SessionContext)> = (0..8)
                .map(|_| {
                    (
                        Uuid::now_v7(),
                        SessionContext {
                            session_id: Uuid::now_v7(),
                            user_id: Uuid::now_v7(),
                            org_id: Uuid::now_v7(),
                            org_role: OrgRole::Member,
                        },
                    )
                })
                .collect();
            let access = Arc::clone(&access);
            let checks = Arc::clone(&checks);
            handles.push(tokio::spawn(async move {
                run_checks(access, checks, asset_id, Duration::from_secs(30), members).await
            }));
        }
        tokio::time::timeout(Duration::from_secs(10), entered_rx.wait_for(|n| *n >= 4))
            .await
            .expect("four checks enter within the bound")
            .unwrap();
        assert_eq!(
            max.load(Ordering::SeqCst),
            4,
            "four in flight while the gate is held, never more"
        );
        let _ = gate_tx.send(true);
        for handle in handles {
            let answers = tokio::time::timeout(Duration::from_secs(10), handle)
                .await
                .expect("the rounds finish within the bound")
                .unwrap();
            assert_eq!(answers.len(), 8);
        }
        assert_eq!(
            max.load(Ordering::SeqCst),
            4,
            "the cap held across every round"
        );
    }
}
