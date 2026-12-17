#![allow(
    clippy::todo,
    unused_variables,
    dead_code,
    reason = "contract stubs: the bodies are todo!() until the build lands"
)]
//! The document socket's binary frames and close codes (W4-3 PR B, plan items 9 and 10). A binary
//! frame is `[u8 tag][payload]`; every integer is a Yjs varuint. Text is only the auth frame.

use serde::{Deserialize, Serialize};

use crate::access::DocRole;

/// Client to server: the state vector the client has. The server answers with `SYNC`.
pub const TAG_HELLO: u8 = 0x01;
/// Server to client: `[generation][role][varuint len][server state vector][diff]`.
pub const TAG_SYNC: u8 = 0x02;
/// Both ways: `[generation][update v1]`.
pub const TAG_UPDATE: u8 = 0x03;
/// Server to client: `[generation][seq]`, sent to the sender after the commit.
pub const TAG_ACK: u8 = 0x04;
/// Both ways: client to server `[JSON object]`; server to client `[JSON identity and state]`.
pub const TAG_AWARENESS: u8 = 0x05;
/// Server to client: `[JSON {"code"}]`, before every 44xx close.
pub const TAG_ERROR: u8 = 0x06;

/// Normal shutdown of the process (`1001`).
pub const CLOSE_GOING_AWAY: u16 = 1001;
/// A message is longer than the frame cap (`1009`).
pub const CLOSE_MESSAGE_TOO_BIG: u16 = 1009;
/// The server cannot serve the socket now; try again (`1013`).
pub const CLOSE_TRY_AGAIN_LATER: u16 = 1013;
/// A frame is malformed, out of order, or breaks the room's rules (`4400`).
pub const CLOSE_INVALID_FRAME: u16 = 4400;
/// The ticket is missing, expired, used, or for another asset or origin (`4401`).
pub const CLOSE_UNAUTHORIZED: u16 = 4401;
/// The caller may not do this (`4403`).
pub const CLOSE_FORBIDDEN: u16 = 4403;
/// The auth or HELLO frame did not come in time, or no frame came in time (`4408`).
pub const CLOSE_TIMEOUT: u16 = 4408;
/// The generation is not the room's, or the client must refetch the state (`4409`).
pub const CLOSE_STALE_GENERATION: u16 = 4409;
/// Too many sockets, too many frames, or too many strikes (`4429`).
pub const CLOSE_RATE_LIMITED: u16 = 4429;

/// Why a frame did not decode. Carries no frame content.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum FrameError {
    #[error("frame is empty")]
    Empty,
    #[error("unknown frame tag")]
    UnknownTag(u8),
    #[error("frame is truncated")]
    Truncated,
    #[error("varint is malformed")]
    MalformedVarint,
    #[error("role byte is unknown")]
    UnknownRole(u8),
    #[error("error payload is not the expected JSON")]
    MalformedError,
}

/// A frame the client sends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientFrame {
    /// `[generation][state vector v1]`. The state vector runs to the end of the frame.
    Hello {
        generation: i64,
        state_vector: Vec<u8>,
    },
    /// `[generation][update v1]`.
    Update { generation: i64, update: Vec<u8> },
    /// `[JSON object]`. Empty clears the client's awareness.
    Awareness { json: Vec<u8> },
}

/// A frame the server sends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerFrame {
    /// `[generation][role][varuint len][server state vector][diff]`.
    Sync {
        generation: i64,
        role: DocRole,
        state_vector: Vec<u8>,
        diff: Vec<u8>,
    },
    /// `[generation][update v1]`, for the other members.
    Update { generation: i64, update: Vec<u8> },
    /// `[generation][seq]`, for the sender, after the commit.
    Ack { generation: i64, seq: i64 },
    /// `[JSON {"connId","userId","displayName","role","state"}]`. `state` is null on leave.
    Awareness { json: Vec<u8> },
    /// `[JSON {"code"}]`, before a 44xx close.
    Error { code: String },
}

/// The JSON body of an `ERROR` frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorBody {
    pub code: String,
}

/// Encodes `value` as a Yjs varuint: seven bits a byte, low bits first, the high bit set on every
/// byte but the last.
pub fn encode_varuint(value: u64) -> Vec<u8> {
    todo!()
}

/// Reads one Yjs varuint from the front of `input`. Returns the value and the bytes it took.
pub fn read_varuint(input: &[u8]) -> Result<(u64, usize), FrameError> {
    todo!()
}

/// Encodes a client frame: the tag, then the payload of the variant.
pub fn encode_client_frame(frame: &ClientFrame) -> Vec<u8> {
    todo!()
}

/// Decodes a client frame. A tag that is not a client tag is `UnknownTag`.
pub fn decode_client_frame(bytes: &[u8]) -> Result<ClientFrame, FrameError> {
    todo!()
}

/// Encodes a server frame: the tag, then the payload of the variant.
pub fn encode_server_frame(frame: &ServerFrame) -> Vec<u8> {
    todo!()
}

/// Decodes a server frame. Used by the clients the tests drive.
pub fn decode_server_frame(bytes: &[u8]) -> Result<ServerFrame, FrameError> {
    todo!()
}
