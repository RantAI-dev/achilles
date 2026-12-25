//! What the rest of the process can ask of the engine thread.
//!
//! Every command carries the place for its answer. The engine thread never waits to give it: a
//! caller that went away simply does not read it.
//!
//! A command that decides something about people says when its call was signed (`called_at`), in
//! seconds since 1970 by the clock of the API server ([`EngineHandle::called_at`]).
//!
//! [`EngineHandle::called_at`]: crate::EngineHandle::called_at
//!
//! Limits and the recorder's flag are not here yet. They become fields of [`Command::Join`] and
//! new commands, and new kinds of [`HostError`].

use crabkit_proto as pb;
use crabkit_rtc::{ApiError, EngineStats, JoinError, JoinParams};
use tokio::sync::oneshot;

use crate::session::{Session, SessionId};

/// Why a call did not do what it was asked.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum HostError {
    /// The engine did not get to the command in the configured time: too many wait already, or
    /// it pauses them. The engine passes the command over when it reaches it. Only a command it
    /// was running in the very moment the time ran out has been done all the same, so read the
    /// state again before repeating a call that must not happen twice. The one exception is
    /// [`EngineHandle::signal_closed`](crate::EngineHandle::signal_closed), which is run late.
    #[error("the media engine is busy")]
    Busy,
    /// The engine thread has ended or is shutting down.
    #[error("the media engine has stopped")]
    Stopped,
    /// The session is over: the participant left, was removed or resumed elsewhere.
    #[error("the signalling session has ended")]
    SessionEnded,
    /// The person was removed or the room was deleted after the token had been signed.
    #[error("the token no longer lets anybody in")]
    Withdrawn,
    /// The attributes of the person would be larger than allowed after the update.
    #[error("the attributes are too large")]
    Attributes,
    /// The engine refused the join.
    #[error(transparent)]
    Join(#[from] JoinError),
    /// The engine refused the room or participant call.
    #[error(transparent)]
    Api(#[from] ApiError),
}

/// What the shell knows about a join from its token and its request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JoinCheck {
    /// When the token became valid, in seconds since 1970. What was decided about the person
    /// after that wins over what the token says.
    pub issued_at: i64,
    /// For a resume: the `sid` the client had. The engine finds the participant by identity, and
    /// this says whether it is still the same one.
    pub participant_sid: Option<String>,
}

/// What a participant is and may do right now, for a token that says so.
#[derive(Debug, Clone, PartialEq)]
pub struct Current {
    pub room: String,
    pub info: pb::ParticipantInfo,
}

pub(crate) type Reply<T> = oneshot::Sender<Result<T, HostError>>;

pub(crate) enum Command {
    Join {
        params: Box<JoinParams>,
        check: Option<JoinCheck>,
        reply: Reply<Session>,
    },
    MayJoin {
        room: String,
        identity: String,
        issued_at: i64,
        reply: Reply<()>,
    },
    Current {
        session: SessionId,
        reply: Reply<Current>,
    },
    Signal {
        session: SessionId,
        request: Box<pb::SignalRequest>,
        reply: Reply<()>,
    },
    SignalClosed {
        session: SessionId,
        reply: Reply<()>,
    },
    ListRooms {
        names: Vec<String>,
        reply: Reply<Vec<pb::Room>>,
    },
    CreateRoom {
        request: Box<pb::CreateRoomRequest>,
        reply: Reply<pb::Room>,
    },
    DeleteRoom {
        room: String,
        called_at: Option<i64>,
        reply: Reply<()>,
    },
    ListParticipants {
        room: String,
        reply: Reply<Vec<pb::ParticipantInfo>>,
    },
    GetParticipant {
        room: String,
        identity: String,
        reply: Reply<pb::ParticipantInfo>,
    },
    RemoveParticipant {
        room: String,
        identity: String,
        called_at: Option<i64>,
        reply: Reply<()>,
    },
    UpdateParticipant {
        request: Box<pb::UpdateParticipantRequest>,
        called_at: Option<i64>,
        reply: Reply<pb::ParticipantInfo>,
    },
    MutePublishedTrack {
        room: String,
        identity: String,
        track_sid: String,
        muted: bool,
        reply: Reply<pb::TrackInfo>,
    },
    SendData {
        request: Box<pb::SendDataRequest>,
        reply: Reply<()>,
    },
    Stats {
        reply: Reply<HostStats>,
    },
    #[cfg(test)]
    Fault {
        fault: crate::fault::Fault,
        reply: Reply<()>,
    },
}

impl Command {
    /// Whether the caller no longer waits for the answer: its time ran out and it was told
    /// `Busy`, or it went away. Such a command is not run, so that nothing happens long after
    /// its caller was told that nothing did.
    ///
    /// A closed signalling connection is the exception and runs late on purpose. It is news for
    /// the engine, not a wish, and nobody would bring it a second time.
    pub(crate) fn given_up(&self) -> bool {
        match self {
            Self::Join { reply, .. } => reply.is_closed(),
            Self::SignalClosed { .. } => false,
            Self::Current { reply, .. } => reply.is_closed(),
            Self::MayJoin { reply, .. }
            | Self::Signal { reply, .. }
            | Self::DeleteRoom { reply, .. }
            | Self::RemoveParticipant { reply, .. }
            | Self::SendData { reply, .. } => reply.is_closed(),
            Self::ListRooms { reply, .. } => reply.is_closed(),
            Self::CreateRoom { reply, .. } => reply.is_closed(),
            Self::ListParticipants { reply, .. } => reply.is_closed(),
            Self::GetParticipant { reply, .. } | Self::UpdateParticipant { reply, .. } => {
                reply.is_closed()
            }
            Self::MutePublishedTrack { reply, .. } => reply.is_closed(),
            Self::Stats { reply } => reply.is_closed(),
            #[cfg(test)]
            Self::Fault { reply, .. } => reply.is_closed(),
        }
    }
}

/// What the engine thread holds right now. After everybody has left, everything but `engine.rooms`
/// is zero, and that too once the rooms have closed.
#[derive(Debug, Clone, Copy, Default)]
pub struct HostStats {
    pub engine: EngineStats,
    /// Signalling sessions that still take messages.
    pub sessions: usize,
    /// Tasks that still hold a signal queue of the engine. At least `sessions`: a participant
    /// whose socket closed keeps its task until it resumes or is closed.
    pub signal_tasks: usize,
    /// Open ICE over TCP connections, each with one task.
    pub tcp_connections: usize,
    /// ICE over TCP connections ever handed to the engine, and ever taken back from it.
    pub tcp_opened: u64,
    pub tcp_closed: u64,
    /// ICE over TCP connections ever refused at a limit.
    pub tcp_refused: u64,
    /// Events ever dropped because the shell did not take them.
    pub events_lost: u64,
}
