//! The document socket's binary frames and close codes (W4-3 PR B, plan items 9 and 10). A binary
//! frame is `[u8 tag][payload]`; every integer is a Yjs varuint. Text is only the auth frame.

use achilles_core::error_codes::ErrorCode;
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
/// Server to client: `[JSON {"threadId","change"}]`, for members with commenter or better.
pub const TAG_COMMENTS: u8 = 0x07;
/// Server to client: `[role byte]`, the member's own role, changed while the socket stays open.
pub const TAG_ROLE: u8 = 0x08;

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
/// One update costs more to apply than the room spends on one (`4413`).
pub const CLOSE_TOO_COSTLY: u16 = 4413;
/// Too many sockets, too many frames, or too many strikes (`4429`).
pub const CLOSE_RATE_LIMITED: u16 = 4429;

/// The `ERROR` code of a SYNC that is too large for the outbound queue. The client rule for it is
/// in the plan (item 10), so the string is part of the wire contract.
pub const STATE_REFETCH: &str = "state_refetch";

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

/// A close the socket sends: its code, and the `ERROR` frame that precedes it when the code is a
/// 44xx one (plan item 10: every 44xx close is preceded by `ERROR`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Close {
    pub(crate) code: u16,
    pub(crate) error: Option<&'static str>,
}

impl Close {
    /// A close with no `ERROR` frame, for the 1xxx codes.
    pub(crate) const fn plain(code: u16) -> Self {
        Self { code, error: None }
    }

    /// A close whose `ERROR` code is the one its 44xx code maps to.
    pub(crate) fn coded(code: u16) -> Self {
        Self {
            code,
            error: error_text(code),
        }
    }

    /// The SYNC is larger than the outbound queue: the client refetches the state over HTTP.
    pub(crate) const fn state_refetch() -> Self {
        Self {
            code: CLOSE_STALE_GENERATION,
            error: Some(STATE_REFETCH),
        }
    }
}

/// The `ERROR` code of a 44xx close, from the shared error registry. `None` for the other codes.
pub(crate) fn error_text(code: u16) -> Option<&'static str> {
    let error = match code {
        CLOSE_INVALID_FRAME => ErrorCode::InvalidRequest,
        CLOSE_UNAUTHORIZED => ErrorCode::Unauthenticated,
        CLOSE_FORBIDDEN => ErrorCode::PermissionDenied,
        CLOSE_TIMEOUT => ErrorCode::Timeout,
        CLOSE_STALE_GENERATION => ErrorCode::Conflict,
        CLOSE_TOO_COSTLY => ErrorCode::UpdateTooCostly,
        CLOSE_RATE_LIMITED => ErrorCode::RateLimited,
        _ => return None,
    };
    Some(error.as_str())
}

/// Encodes `value` as a Yjs varuint: seven bits a byte, low bits first, the high bit set on every
/// byte but the last.
pub fn encode_varuint(mut value: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(1);
    loop {
        let low = (value & 0x7F) as u8;
        value >>= 7;
        if value == 0 {
            out.push(low);
            return out;
        }
        out.push(low | 0x80);
    }
}

/// Reads one Yjs varuint from the front of `input`. Returns the value and the bytes it took.
pub fn read_varuint(input: &[u8]) -> Result<(u64, usize), FrameError> {
    let mut value: u64 = 0;
    for (index, byte) in input.iter().copied().enumerate() {
        // A u64 takes ten varuint bytes, and the tenth holds one bit.
        if index >= 10 {
            return Err(FrameError::MalformedVarint);
        }
        let bits = u64::from(byte & 0x7F);
        if index == 9 && bits > 1 {
            return Err(FrameError::MalformedVarint);
        }
        value |= bits << (7 * index);
        if byte & 0x80 == 0 {
            return Ok((value, index + 1));
        }
    }
    Err(FrameError::Truncated)
}

/// Reads fields off the front of a payload.
struct Reader<'a> {
    rest: &'a [u8],
}

impl<'a> Reader<'a> {
    fn new(rest: &'a [u8]) -> Self {
        Self { rest }
    }

    fn varuint(&mut self) -> Result<u64, FrameError> {
        let (value, used) = read_varuint(self.rest)?;
        self.rest = self.rest.get(used..).unwrap_or_default();
        Ok(value)
    }

    fn byte(&mut self) -> Result<u8, FrameError> {
        let (first, rest) = self.rest.split_first().ok_or(FrameError::Truncated)?;
        self.rest = rest;
        Ok(*first)
    }

    fn take(&mut self, len: usize) -> Result<&'a [u8], FrameError> {
        let (head, tail) = self
            .rest
            .split_at_checked(len)
            .ok_or(FrameError::Truncated)?;
        self.rest = tail;
        Ok(head)
    }

    fn remaining(self) -> &'a [u8] {
        self.rest
    }
}

fn role_byte(role: DocRole) -> u8 {
    match role {
        DocRole::Viewer => 0,
        DocRole::Commenter => 1,
        DocRole::Editor => 2,
    }
}

fn role_from_byte(byte: u8) -> Result<DocRole, FrameError> {
    match byte {
        0 => Ok(DocRole::Viewer),
        1 => Ok(DocRole::Commenter),
        2 => Ok(DocRole::Editor),
        other => Err(FrameError::UnknownRole(other)),
    }
}

/// Encodes a client frame: the tag, then the payload of the variant.
pub fn encode_client_frame(frame: &ClientFrame) -> Vec<u8> {
    match frame {
        ClientFrame::Hello {
            generation,
            state_vector,
        } => with_generation(TAG_HELLO, *generation, state_vector),
        ClientFrame::Update { generation, update } => {
            with_generation(TAG_UPDATE, *generation, update)
        }
        ClientFrame::Awareness { json } => tagged(TAG_AWARENESS, json),
    }
}

/// Decodes a client frame. A tag that is not a client tag is `UnknownTag`.
pub fn decode_client_frame(bytes: &[u8]) -> Result<ClientFrame, FrameError> {
    let (tag, payload) = bytes.split_first().ok_or(FrameError::Empty)?;
    match *tag {
        TAG_HELLO => {
            let mut reader = Reader::new(payload);
            let generation = reader.varuint()? as i64;
            Ok(ClientFrame::Hello {
                generation,
                state_vector: reader.remaining().to_vec(),
            })
        }
        TAG_UPDATE => {
            let mut reader = Reader::new(payload);
            let generation = reader.varuint()? as i64;
            Ok(ClientFrame::Update {
                generation,
                update: reader.remaining().to_vec(),
            })
        }
        TAG_AWARENESS => Ok(ClientFrame::Awareness {
            json: payload.to_vec(),
        }),
        other => Err(FrameError::UnknownTag(other)),
    }
}

/// Encodes a server frame: the tag, then the payload of the variant.
pub fn encode_server_frame(frame: &ServerFrame) -> Vec<u8> {
    match frame {
        ServerFrame::Sync {
            generation,
            role,
            state_vector,
            diff,
        } => {
            let mut out = vec![TAG_SYNC];
            out.extend(encode_varuint(*generation as u64));
            out.push(role_byte(*role));
            out.extend(encode_varuint(state_vector.len() as u64));
            out.extend_from_slice(state_vector);
            out.extend_from_slice(diff);
            out
        }
        ServerFrame::Update { generation, update } => {
            with_generation(TAG_UPDATE, *generation, update)
        }
        ServerFrame::Ack { generation, seq } => {
            let mut out = with_generation(TAG_ACK, *generation, &[]);
            out.extend(encode_varuint(*seq as u64));
            out
        }
        ServerFrame::Awareness { json } => tagged(TAG_AWARENESS, json),
        ServerFrame::Error { code } => {
            let body = serde_json::to_vec(&ErrorBody { code: code.clone() }).unwrap_or_default();
            tagged(TAG_ERROR, &body)
        }
    }
}

/// Encodes the `COMMENTS` frame: a comment thread changed. It holds ids, never text. It is not a
/// [`ServerFrame`] variant: the room acceptance tests match that enum without a wildcard.
pub(crate) fn encode_comments_frame(json: &[u8]) -> Vec<u8> {
    tagged(TAG_COMMENTS, json)
}

/// Encodes the `ROLE` frame: the member's own role, changed in place. Like `COMMENTS`, it is not a
/// [`ServerFrame`] variant.
pub(crate) fn encode_role_frame(role: DocRole) -> Vec<u8> {
    tagged(TAG_ROLE, &[role_byte(role)])
}

/// Decodes a server frame. Used by the clients the tests drive.
pub fn decode_server_frame(bytes: &[u8]) -> Result<ServerFrame, FrameError> {
    let (tag, payload) = bytes.split_first().ok_or(FrameError::Empty)?;
    match *tag {
        TAG_SYNC => {
            let mut reader = Reader::new(payload);
            let generation = reader.varuint()? as i64;
            let role = role_from_byte(reader.byte()?)?;
            let len = usize::try_from(reader.varuint()?).map_err(|_| FrameError::Truncated)?;
            let state_vector = reader.take(len)?.to_vec();
            Ok(ServerFrame::Sync {
                generation,
                role,
                state_vector,
                diff: reader.remaining().to_vec(),
            })
        }
        TAG_UPDATE => {
            let mut reader = Reader::new(payload);
            let generation = reader.varuint()? as i64;
            Ok(ServerFrame::Update {
                generation,
                update: reader.remaining().to_vec(),
            })
        }
        TAG_ACK => {
            let mut reader = Reader::new(payload);
            let generation = reader.varuint()? as i64;
            let seq = reader.varuint()? as i64;
            Ok(ServerFrame::Ack { generation, seq })
        }
        TAG_AWARENESS => Ok(ServerFrame::Awareness {
            json: payload.to_vec(),
        }),
        TAG_ERROR => {
            let body: ErrorBody =
                serde_json::from_slice(payload).map_err(|_| FrameError::MalformedError)?;
            Ok(ServerFrame::Error { code: body.code })
        }
        other => Err(FrameError::UnknownTag(other)),
    }
}

/// `[tag][varuint generation][payload]`.
fn with_generation(tag: u8, generation: i64, payload: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    out.extend(encode_varuint(generation as u64));
    out.extend_from_slice(payload);
    out
}

/// `[tag][payload]`.
fn tagged(tag: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 1);
    out.push(tag);
    out.extend_from_slice(payload);
    out
}
