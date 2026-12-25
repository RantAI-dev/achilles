//! The handle that code on any tokio runtime uses to talk to the engine thread.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crabkit_proto as pb;
use crabkit_rtc::JoinParams;
use tokio::sync::{Notify, mpsc, oneshot};

use crate::command::{Command, Current, HostError, HostStats, JoinCheck, Reply};
use crate::session::{Session, SessionId};

/// Asks the engine thread to stop, past any commands that wait.
#[derive(Default)]
pub(crate) struct Stop {
    asked: AtomicBool,
    notify: Notify,
}

impl Stop {
    fn ask(&self) {
        self.asked.store(true, Ordering::Release);
        self.notify.notify_one();
    }

    pub(crate) fn asked(&self) -> bool {
        self.asked.load(Ordering::Acquire)
    }

    /// Ends when a stop has been asked for.
    pub(crate) async fn wait(&self) {
        while !self.asked() {
            self.notify.notified().await;
        }
    }
}

/// Talks to the engine thread. Clone it freely: when the last clone is dropped, the engine
/// shuts down as [`EngineHandle::shutdown`] does.
#[derive(Clone)]
pub struct EngineHandle {
    commands: mpsc::Sender<Command>,
    stop: Arc<Stop>,
    wait: Duration,
    decisions_kept: Duration,
    called_at: Option<i64>,
}

// The shell shares one handle between all its request handlers.
const _: fn() = || {
    fn shared<T: Clone + Send + Sync + 'static>() {}
    shared::<EngineHandle>();
};

impl EngineHandle {
    pub(crate) fn new(
        commands: mpsc::Sender<Command>,
        stop: Arc<Stop>,
        wait: Duration,
        decisions_kept: Duration,
    ) -> Self {
        Self {
            commands,
            stop,
            wait,
            decisions_kept,
            called_at: None,
        }
    }

    /// A handle for one call of the server API, whose token was signed at `issued_at` (its `nbf`).
    /// What the call decides about people counts for every token signed up to then, and for none
    /// signed later. Only for a token that was signed for this one call: the start of another says
    /// nothing about when the call was made.
    pub fn called_at(&self, issued_at: i64) -> Self {
        Self {
            called_at: Some(issued_at),
            ..self.clone()
        }
    }

    /// How long the engine remembers its decisions about people and rooms
    /// ([`HostLimits::decisions_kept`](crate::HostLimits::decisions_kept)). A token that is good
    /// for longer can not be compared with all of them.
    pub fn decisions_kept(&self) -> Duration {
        self.decisions_kept
    }

    /// Sends a command and waits for its answer, for at most the configured time in total. Past
    /// it the caller gets `Busy`, whether the command waited for a place or for the engine, and
    /// the engine passes the command over when it reaches it. Dropping the returned future is
    /// safe at any point and has the same effect: the engine does not wait for the caller.
    ///
    /// Only [`Command::SignalClosed`] is run however late the engine reaches it, because the
    /// connection is closed whether or not somebody waits for the answer.
    async fn call<T>(&self, command: impl FnOnce(Reply<T>) -> Command) -> Result<T, HostError> {
        let (reply, answer) = oneshot::channel();
        let asked = async {
            if self.commands.send(command(reply)).await.is_err() {
                return Err(HostError::Stopped);
            }
            answer.await.unwrap_or(Err(HostError::Stopped))
        };
        tokio::time::timeout(self.wait, asked)
            .await
            .unwrap_or(Err(HostError::Busy))
    }

    /// Joins a participant, or resumes one when `params.reconnect` is set. If the caller goes
    /// away before it has the session, the engine treats that as a closed connection.
    ///
    /// This is for a caller that decides itself who joins. One that has a token uses
    /// [`EngineHandle::join_with_token`].
    pub async fn join(&self, params: JoinParams) -> Result<Session, HostError> {
        self.join_checked(params, None).await
    }

    /// Joins or resumes like [`EngineHandle::join`], and first compares the token with what was
    /// decided after it was signed: a person who was removed, or whose room was deleted, gets
    /// [`HostError::Withdrawn`], and rights that were changed replace those in `params`.
    pub async fn join_with_token(
        &self,
        params: JoinParams,
        check: JoinCheck,
    ) -> Result<Session, HostError> {
        self.join_checked(params, Some(check)).await
    }

    async fn join_checked(
        &self,
        params: JoinParams,
        check: Option<JoinCheck>,
    ) -> Result<Session, HostError> {
        let params = Box::new(params);
        self.call(|reply| Command::Join {
            params,
            check,
            reply,
        })
        .await
    }

    /// Whether a token signed at `issued_at` still lets its bearer in. It changes nothing.
    pub async fn may_join(
        &self,
        room: String,
        identity: String,
        issued_at: i64,
    ) -> Result<(), HostError> {
        self.call(|reply| Command::MayJoin {
            room,
            identity,
            issued_at,
            reply,
        })
        .await
    }

    /// What the participant of an open session is and may do right now.
    pub async fn current(&self, session: SessionId) -> Result<Current, HostError> {
        self.call(|reply| Command::Current { session, reply }).await
    }

    /// One message from the participant's signalling connection.
    pub async fn signal(
        &self,
        session: SessionId,
        request: pb::SignalRequest,
    ) -> Result<(), HostError> {
        let request = Box::new(request);
        self.call(|reply| Command::Signal {
            session,
            request,
            reply,
        })
        .await
    }

    /// The participant's signalling connection closed. The engine keeps the participant for a
    /// resume when its media is up.
    ///
    /// Unlike every other call this one still happens after `Busy` if it had its place in the
    /// queue. Dropping the session's receiver does the same without a place in the queue, so a
    /// caller that drops the session need not call again.
    pub async fn signal_closed(&self, session: SessionId) -> Result<(), HostError> {
        self.call(|reply| Command::SignalClosed { session, reply })
            .await
    }

    /// The rooms with these names, or all rooms for an empty list.
    pub async fn list_rooms(&self, names: Vec<String>) -> Result<Vec<pb::Room>, HostError> {
        self.call(|reply| Command::ListRooms { names, reply }).await
    }

    /// Creates the room, or changes the settings of an existing one.
    pub async fn create_room(&self, request: pb::CreateRoomRequest) -> Result<pb::Room, HostError> {
        let request = Box::new(request);
        self.call(|reply| Command::CreateRoom { request, reply })
            .await
    }

    pub async fn delete_room(&self, room: String) -> Result<(), HostError> {
        let called_at = self.called_at;
        self.call(|reply| Command::DeleteRoom {
            room,
            called_at,
            reply,
        })
        .await
    }

    pub async fn list_participants(
        &self,
        room: String,
    ) -> Result<Vec<pb::ParticipantInfo>, HostError> {
        self.call(|reply| Command::ListParticipants { room, reply })
            .await
    }

    pub async fn get_participant(
        &self,
        room: String,
        identity: String,
    ) -> Result<pb::ParticipantInfo, HostError> {
        self.call(|reply| Command::GetParticipant {
            room,
            identity,
            reply,
        })
        .await
    }

    pub async fn remove_participant(
        &self,
        room: String,
        identity: String,
    ) -> Result<(), HostError> {
        let called_at = self.called_at;
        self.call(|reply| Command::RemoveParticipant {
            room,
            identity,
            called_at,
            reply,
        })
        .await
    }

    /// The attributes in the request are added to those the person has. When all of them together
    /// are over the limit of the engine, nothing is changed.
    pub async fn update_participant(
        &self,
        request: pb::UpdateParticipantRequest,
    ) -> Result<pb::ParticipantInfo, HostError> {
        let request = Box::new(request);
        let called_at = self.called_at;
        self.call(|reply| Command::UpdateParticipant {
            request,
            called_at,
            reply,
        })
        .await
    }

    pub async fn mute_published_track(
        &self,
        room: String,
        identity: String,
        track_sid: String,
        muted: bool,
    ) -> Result<pb::TrackInfo, HostError> {
        self.call(|reply| Command::MutePublishedTrack {
            room,
            identity,
            track_sid,
            muted,
            reply,
        })
        .await
    }

    pub async fn send_data(&self, request: pb::SendDataRequest) -> Result<(), HostError> {
        let request = Box::new(request);
        self.call(|reply| Command::SendData { request, reply })
            .await
    }

    /// What the engine thread holds right now.
    pub async fn stats(&self) -> Result<HostStats, HostError> {
        self.call(|reply| Command::Stats { reply }).await
    }

    /// Closes every room with the reason "server shutdown", waits at most the configured time
    /// for the last messages and events to be taken, and ends the engine thread. Returns when the
    /// thread no longer takes commands. Commands that still waited are answered `Stopped`.
    ///
    /// A second call does not shorten the wait. It is the program that ends at once on a second
    /// signal.
    pub async fn shutdown(&self) {
        self.stop.ask();
        self.commands.closed().await;
    }

    #[cfg(test)]
    pub(crate) async fn fault(&self, fault: crate::fault::Fault) -> Result<(), HostError> {
        self.call(|reply| Command::Fault { fault, reply }).await
    }
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        reason = "tests"
    )]

    use super::*;

    fn handle(waiting: usize) -> (EngineHandle, mpsc::Receiver<Command>) {
        let (tx, rx) = mpsc::channel(waiting);
        (
            EngineHandle::new(tx, Arc::default(), Duration::from_secs(2), Duration::ZERO),
            rx,
        )
    }

    /// Nobody takes commands here, as when the engine is busy with something else.
    #[tokio::test(start_paused = true)]
    async fn a_full_queue_answers_busy_after_the_fixed_wait() {
        let (handle, _commands) = handle(2);
        let waiting: Vec<_> = (0..2)
            .map(|_| {
                let handle = handle.clone();
                tokio::spawn(async move { handle.stats().await.map(|_| ()) })
            })
            .collect();
        tokio::task::yield_now().await;

        let started = tokio::time::Instant::now();
        let third = handle.list_rooms(Vec::new()).await;
        assert!(matches!(third, Err(HostError::Busy)), "{third:?}");
        let waited = started.elapsed();
        assert!(waited >= Duration::from_secs(2), "{waited:?}");
        assert!(waited < Duration::from_millis(2100), "{waited:?}");
        for task in waiting {
            assert!(
                matches!(task.await.unwrap(), Err(HostError::Busy)),
                "a place is no answer"
            );
        }
    }

    /// The engine sees that the caller gave up, and can pass the command over.
    #[tokio::test(start_paused = true)]
    async fn a_command_without_an_answer_in_time_is_marked_as_given_up() {
        let (handle, mut commands) = handle(2);
        let answer = handle.delete_room("weekly-sync".into()).await;
        assert!(matches!(answer, Err(HostError::Busy)), "{answer:?}");
        let command = commands.recv().await.expect("the command had its place");
        assert!(command.given_up());

        let call = tokio::spawn(async move { handle.delete_room("weekly-sync".into()).await });
        let command = commands.recv().await.expect("the second command");
        assert!(!command.given_up(), "its caller still waits");
        drop(call);
    }

    #[tokio::test(start_paused = true)]
    async fn a_place_that_frees_in_time_is_taken() {
        let (handle, mut commands) = handle(1);
        let first = tokio::spawn({
            let handle = handle.clone();
            async move { handle.stats().await.map(|_| ()) }
        });
        tokio::task::yield_now().await;
        let second = tokio::spawn({
            let handle = handle.clone();
            async move { handle.delete_room("weekly-sync".into()).await }
        });
        tokio::time::sleep(Duration::from_millis(1900)).await;
        let Some(Command::Stats { reply }) = commands.recv().await else {
            panic!("the first command")
        };
        reply.send(Ok(HostStats::default())).unwrap();
        let Some(Command::DeleteRoom { room, reply, .. }) = commands.recv().await else {
            panic!("the second")
        };
        assert_eq!(room, "weekly-sync");
        reply.send(Ok(())).unwrap();
        assert!(first.await.unwrap().is_ok());
        assert!(second.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn a_stopped_engine_answers_stopped() {
        let (handle, commands) = handle(1);
        drop(commands);
        assert!(matches!(handle.stats().await, Err(HostError::Stopped)));

        // A command that was taken and then thrown away at shutdown.
        let (handle, mut commands) = self::handle(1);
        let call = tokio::spawn(async move { handle.stats().await.map(|_| ()) });
        drop(commands.recv().await);
        assert!(matches!(call.await.unwrap(), Err(HostError::Stopped)));
    }
}
