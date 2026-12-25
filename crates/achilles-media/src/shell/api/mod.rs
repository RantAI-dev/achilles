//! LiveKit's server API: `POST /twirp/livekit.RoomService/<method>`, as our API server calls it.
//!
//! The token decides first, from the headers alone. A caller without the right for a method is
//! answered before a byte of the request has been read. The one thing the headers cannot say is
//! which room the request is about: that is compared as soon as it has been read, before anything
//! else is looked at.
//!
//! **Places.** A call does not ask for a place as a join does ([`super::doors`]), because it is no
//! person. There are more connections than places for people, and when those are taken as well a
//! call gets the place of one that nothing depends on. From the moment its token has passed, no
//! other connection gets its own. So a host can remove somebody while the server is full of
//! clients. A connection carries one call and closes: our server makes
//! a few calls a minute, and connections kept open for the next one would take up the few that are
//! left when the server is full. Rejected: places that are set aside for the address of the API
//! server, which needs one more setting that can be wrong on the day it matters.
//!
//! A token that lets somebody join never opens the API, whatever else it grants, because a browser
//! holds it.
//!
//! Every path under `/twirp` ends up here, and so does a `POST` to any path the server does not
//! have. Our API server takes each 404 for "it is gone already", so a call that arrives at a wrong
//! address is answered like one with an unknown method.

mod error;
mod read;

use std::collections::HashMap;
use std::error::Error as _;
use std::sync::Arc;

use achilles_media_token::VideoGrant;
use axum::body::Body;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{self, HeaderMap, HeaderValue, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use crabkit_proto as pb;
use crabkit_proto::Message;

use self::error::{Code, Failure};
use self::read::{FromJson, Malformed};
use super::Shell;
use super::connection::Peer;
use super::doors::Place;
use super::json::{Style, ToJson};
use super::limits::ShellLimits;
use super::message::{Unacceptable, participant};
use super::request::{MAX_NAME_IN_ROOM, bearer};
use crate::EngineHandle;

/// Names in one request: rooms to list, or receivers of data. As many as the engine takes from a
/// client, and as many as there can be people here.
const MAX_NAMES: usize = 1024;

const JSON: &str = "application/json";
const PROTOBUF: &str = "application/protobuf";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Method {
    CreateRoom,
    DeleteRoom,
    ListRooms,
    ListParticipants,
    GetParticipant,
    RemoveParticipant,
    MutePublishedTrack,
    UpdateParticipant,
    SendData,
}

impl Method {
    fn of(path: &str) -> Option<Self> {
        Some(match path.strip_prefix("/twirp/livekit.RoomService/")? {
            "CreateRoom" => Self::CreateRoom,
            "DeleteRoom" => Self::DeleteRoom,
            "ListRooms" => Self::ListRooms,
            "ListParticipants" => Self::ListParticipants,
            "GetParticipant" => Self::GetParticipant,
            "RemoveParticipant" => Self::RemoveParticipant,
            "MutePublishedTrack" => Self::MutePublishedTrack,
            "UpdateParticipant" => Self::UpdateParticipant,
            "SendData" => Self::SendData,
            _ => return None,
        })
    }

    /// Whether a token with this grant may call the method. `roomAdmin` is for the one room the
    /// token names, so a token that names none is for no room.
    fn is_granted(self, grant: &VideoGrant) -> bool {
        match self {
            Self::CreateRoom | Self::DeleteRoom => grant.room_create,
            Self::ListRooms => grant.room_list,
            Self::ListParticipants
            | Self::GetParticipant
            | Self::RemoveParticipant
            | Self::MutePublishedTrack
            | Self::UpdateParticipant
            | Self::SendData => grant.room_admin && !grant.room.is_empty(),
        }
    }
}

/// How the request is written, and the answer as well.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Form {
    Json,
    Protobuf,
}

impl Form {
    fn of(headers: &HeaderMap) -> Option<Self> {
        let named = headers.get(header::CONTENT_TYPE)?.to_str().ok()?;
        match named.split(';').next()?.trim() {
            JSON => Some(Self::Json),
            PROTOBUF => Some(Self::Protobuf),
            _ => None,
        }
    }

    fn read<T: FromJson + Message + Default>(self, body: Bytes) -> Result<T, Failure> {
        let read = match self {
            Self::Json => T::from_json(&body),
            Self::Protobuf => T::decode(body).map_err(|_| Malformed),
        };
        read.map_err(|Malformed| Failure::new(Code::Malformed, "cannot read the request"))
    }

    fn write<T: ToJson + Message>(self, answer: &T) -> Response {
        let (name, body) = match self {
            Self::Json => (JSON, answer.to_json(Style::Answer).to_string().into_bytes()),
            Self::Protobuf => (PROTOBUF, answer.encode_to_vec()),
        };
        let name = HeaderValue::from_static(name);
        ([(header::CONTENT_TYPE, name)], body).into_response()
    }
}

/// Answers every call, also one that is none.
pub(super) async fn call(
    State(shell): State<Arc<Shell>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    request: Request,
) -> Response {
    let method = Method::of(request.uri().path());
    let method = method.filter(|_| request.method() == http::Method::POST);
    match shell.call(method, peer.place(), request).await {
        Ok(answer) => {
            tracing::debug!(?method, "API call");
            answer
        }
        Err(failure) => {
            // The caller may still be sending what will not be read.
            peer.explained();
            tracing::info!(?method, code = ?failure.code, reason = failure.msg, "API call refused");
            failure.into_response()
        }
    }
}

impl Shell {
    async fn call(
        &self,
        method: Option<Method>,
        place: &Place,
        request: Request,
    ) -> Result<Response, Failure> {
        if self.is_stopping() {
            return Err(Failure::STOPPING);
        }
        let headers = request.headers();
        // Never from the address of the request, which ends up in the logs of proxies.
        let token = headers.get(header::AUTHORIZATION).and_then(bearer);
        let now = (self.config.clock)();
        let verified = token.and_then(|token| self.config.keys.verify(token, now).ok());
        let verified = verified.ok_or(Failure::NO_TOKEN)?;
        let grant = verified.grants.video.unwrap_or_default();
        if grant.room_join {
            return Err(Failure::DENIED);
        }
        // Not a 404 as from LiveKit: that status is kept for a room, a person or a track that is
        // not there.
        let method = method.ok_or(Failure::UNKNOWN)?;
        if !method.is_granted(&grant) {
            return Err(Failure::DENIED);
        }
        if !place.keep() {
            return Err(Failure::NO_PLACE);
        }
        let form = Form::of(headers).ok_or(Failure::new(
            Code::Malformed,
            "the content type must be application/json or application/protobuf",
        ))?;
        let body = body(request.into_body(), self.config.limits.api_request).await?;
        let engine = self.engine.called_at(verified.validity.not_before);
        self.run(&engine, method, &grant.room, form, body).await
    }

    /// `room` is the one the token names, and `engine` knows when the token was signed.
    async fn run(
        &self,
        engine: &EngineHandle,
        method: Method,
        room: &str,
        form: Form,
        body: Bytes,
    ) -> Result<Response, Failure> {
        let limits = &self.config.limits;
        Ok(match method {
            Method::CreateRoom => {
                let request: pb::CreateRoomRequest = form.read(body)?;
                if request.egress.is_some() || !request.agents.is_empty() {
                    let what = "this server starts no recordings and no agents with a room";
                    return Err(Failure::new(Code::Unimplemented, what));
                }
                room_name(&request.name)?;
                participant("", &request.metadata, &HashMap::new(), limits)?;
                form.write(&engine.create_room(request).await?)
            }
            Method::DeleteRoom => {
                let request: pb::DeleteRoomRequest = form.read(body)?;
                room_name(&request.room)?;
                engine.delete_room(request.room).await?;
                form.write(&pb::DeleteRoomResponse {})
            }
            Method::ListRooms => {
                let request: pb::ListRoomsRequest = form.read(body)?;
                few(request.names.len())?;
                let rooms = engine.list_rooms(request.names).await?;
                form.write(&pb::ListRoomsResponse { rooms })
            }
            Method::ListParticipants => {
                let request: pb::ListParticipantsRequest = form.read(body)?;
                same_room(room, &request.room)?;
                let participants = engine.list_participants(request.room).await?;
                form.write(&pb::ListParticipantsResponse { participants })
            }
            Method::GetParticipant => {
                let request: pb::RoomParticipantIdentity = form.read(body)?;
                same_room(room, &request.room)?;
                identity(&request.identity)?;
                let info = engine.get_participant(request.room, request.identity);
                form.write(&info.await?)
            }
            Method::RemoveParticipant => {
                let request: pb::RoomParticipantIdentity = form.read(body)?;
                same_room(room, &request.room)?;
                identity(&request.identity)?;
                let gone = engine.remove_participant(request.room, request.identity);
                gone.await?;
                form.write(&pb::RemoveParticipantResponse {})
            }
            Method::MutePublishedTrack => {
                let request: pb::MuteRoomTrackRequest = form.read(body)?;
                same_room(room, &request.room)?;
                identity(&request.identity)?;
                let track = engine.mute_published_track(
                    request.room,
                    request.identity,
                    request.track_sid,
                    request.muted,
                );
                let track = Some(track.await?);
                form.write(&pb::MuteRoomTrackResponse { track })
            }
            Method::UpdateParticipant => {
                let request: pb::UpdateParticipantRequest = form.read(body)?;
                same_room(room, &request.room)?;
                identity(&request.identity)?;
                participant(
                    &request.name,
                    &request.metadata,
                    &request.attributes,
                    limits,
                )?;
                self.fits_with_what_is_there(&request).await?;
                form.write(&engine.update_participant(request).await?)
            }
            Method::SendData => {
                let request: pb::SendDataRequest = form.read(body)?;
                same_room(room, &request.room)?;
                data(&request, limits)?;
                engine.send_data(request).await?;
                form.write(&pb::SendDataResponse {})
            }
        })
    }

    /// The attributes of an update are added to those the person has, so it is the sum that has
    /// to stay within the limit.
    async fn fits_with_what_is_there(
        &self,
        request: &pb::UpdateParticipantRequest,
    ) -> Result<(), Failure> {
        if request.attributes.is_empty() {
            return Ok(());
        }
        let (room, identity) = (request.room.clone(), request.identity.clone());
        let mut all = self
            .engine
            .get_participant(room, identity)
            .await?
            .attributes;
        for (key, value) in &request.attributes {
            // An empty value takes the attribute away.
            all.insert(key.clone(), value.clone());
        }
        all.retain(|_, value| !value.is_empty());
        Ok(participant("", "", &all, &self.config.limits)?)
    }
}

/// Reads the request, and stops at the limit.
async fn body(body: Body, limit: usize) -> Result<Bytes, Failure> {
    axum::body::to_bytes(body, limit).await.map_err(|error| {
        let too_large = error
            .source()
            .is_some_and(|source| source.is::<http_body_util::LengthLimitError>());
        if too_large {
            Failure::invalid("the request is too large")
        } else {
            Failure::new(Code::Malformed, "cannot read the request")
        }
    })
}

/// The room of the request has to be the room of the token.
fn same_room(granted: &str, asked: &str) -> Result<(), Failure> {
    if granted == asked {
        Ok(())
    } else {
        Err(Failure::DENIED)
    }
}

fn room_name(name: &str) -> Result<(), Failure> {
    match name.len() {
        1..=MAX_NAME_IN_ROOM => Ok(()),
        0 => Err(Failure::invalid("room name cannot be empty")),
        _ => Err(Failure::invalid("room name length exceeds limits")),
    }
}

fn identity(identity: &str) -> Result<(), Failure> {
    match identity.len() {
        1..=MAX_NAME_IN_ROOM => Ok(()),
        0 => Err(Failure::invalid("identity cannot be empty")),
        _ => Err(Failure::invalid("identity length exceeds limits")),
    }
}

fn few(names: usize) -> Result<(), Failure> {
    if names > MAX_NAMES {
        return Err(Failure::invalid("too many names"));
    }
    Ok(())
}

#[allow(deprecated, reason = "receivers named by sid count as well")]
fn data(request: &pb::SendDataRequest, limits: &ShellLimits) -> Result<(), Failure> {
    few(request.destination_sids.len() + request.destination_identities.len())?;
    if request.data.len() > limits.send_data {
        return Err(Failure::invalid("data size exceeds limits"));
    }
    let topic = request.topic.as_deref().unwrap_or_default();
    if topic.len() > MAX_NAME_IN_ROOM {
        return Err(Failure::invalid("topic length exceeds limits"));
    }
    if !matches!(request.nonce.len(), 0 | 16) {
        return Err(Failure::invalid("a nonce has 16 bytes"));
    }
    Ok(())
}

impl From<Unacceptable> for Failure {
    fn from(error: Unacceptable) -> Self {
        Self::invalid(match error {
            Unacceptable::Name => "name length exceeds limits",
            Unacceptable::Metadata => "metadata size exceeds limits",
            Unacceptable::Attributes => "attributes size exceeds limits",
            _ => "the request exceeds limits",
        })
    }
}
