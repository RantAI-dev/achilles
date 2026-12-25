//! From an HTTP request to the parameters of a join: the token, what it grants, and what the
//! client asks for.

use std::collections::HashMap;
use std::time::Duration;

use achilles_media_token::{Grants, Key, Keys, LEEWAY_SECS, TokenError, Validity};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use crabkit_auth::{ClaimGrants, VideoGrant};
use crabkit_proto as pb;
use crabkit_proto::Message as _;
use crabkit_rtc::{JoinParams, is_kept_for_servers};
use pb::client_info::Sdk;
use percent_encoding::percent_decode_str;

use super::limits::ShellLimits;
use super::message::{Unacceptable, participant};
use super::unpack::{Unreadable, from_base64, join_request};
use crate::JoinCheck;
use crate::attributes::merged;

/// Bytes of an identity and of a room name, as in LiveKit. Ours are UUIDs.
pub(super) const MAX_NAME_IN_ROOM: usize = 256;

/// Seconds until a client may try again when the server has no room or no time for it.
const RETRY_AFTER: &str = "2";

/// An answer that is not a join. The client reads the status: 401 means that this token will
/// never do, and it gives up. After anything else but 404 it tries again. 404 means a server
/// without this route, and it would fall back to the older one, so no refusal is a 404.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Refusal {
    pub(crate) status: StatusCode,
    pub(crate) text: &'static str,
}

impl Refusal {
    pub(crate) const FULL: Self = Self::later("the server has no room for another connection");
    pub(crate) const STOPPING: Self = Self::later("the server is going away");
    pub(crate) const BUSY: Self = Self::later("the server is busy");
    pub(crate) const ROOM_FULL: Self = Self::later("room has exceeded its max participants");
    pub(crate) const ROOM_CLOSED: Self = Self::later("room has already closed");
    pub(crate) const ADDRESS: Self = Self {
        status: StatusCode::TOO_MANY_REQUESTS,
        text: "too many connections from this address",
    };
    pub(crate) const NO_WEBSOCKET: Self = Self::bad("this address needs a WebSocket upgrade");
    pub(crate) const WITHDRAWN: Self = Self::denied("the token no longer lets anybody in");
    pub(crate) const NO_ROOM: Self = Self::denied("requested room does not exist");
    const NO_TOKEN: Self = Self::denied("no permissions to access the room");
    const NO_JOIN: Self = Self::denied("permissions denied");
    const NOT_FOR_CLIENTS: Self =
        Self::denied("permissions denied: an attribute of this name is kept for servers");
    const TOO_LONG: Self = Self::denied("invalid token: valid for too long");

    const fn later(text: &'static str) -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            text,
        }
    }

    const fn bad(text: &'static str) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            text,
        }
    }

    const fn denied(text: &'static str) -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            text,
        }
    }
}

impl From<TokenError> for Refusal {
    fn from(error: TokenError) -> Self {
        Self::denied(match error {
            TokenError::Expired => "invalid token: expired",
            TokenError::NotYetValid => "invalid token: not valid yet",
            TokenError::Malformed | TokenError::Signature => "invalid token",
        })
    }
}

impl From<Unacceptable> for Refusal {
    fn from(error: Unacceptable) -> Self {
        Self::bad(match error {
            Unacceptable::Name => "name length exceeds limits",
            Unacceptable::Metadata => "metadata size exceeds limits",
            Unacceptable::Attributes => "attributes size exceeds limits",
            _ => "join request exceeds limits",
        })
    }
}

impl From<Unreadable> for Refusal {
    fn from(error: Unreadable) -> Self {
        Self::bad(match error {
            Unreadable::Malformed => "cannot read join request",
            Unreadable::TooLarge => "join request too large",
        })
    }
}

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        let mut response = (self.status, self.text).into_response();
        let headers = response.headers_mut();
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if self.status == StatusCode::SERVICE_UNAVAILABLE {
            headers.insert(header::RETRY_AFTER, HeaderValue::from_static(RETRY_AFTER));
        }
        response
    }
}

/// The two forms of the join. They differ in how the client says what it wants.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Version {
    /// One query parameter per setting, and a peer connection for each direction.
    Rtc,
    /// Everything in `join_request`, and one peer connection.
    RtcV1,
}

/// A join that the token allows.
pub(crate) struct Arrival {
    pub(crate) params: JoinParams,
    pub(crate) check: JoinCheck,
    /// The key that signed the token, to sign the fresh ones.
    pub(crate) key: Key,
}

/// Whether a token is good for at most `longest`, from its first second to the end of the
/// tolerance after its last one. Its whole life counts and not what is left of it, so the answer
/// for a token is always the same.
pub(super) fn is_short(validity: Validity, longest: Duration) -> bool {
    let life = validity.expires_at.saturating_sub(validity.not_before);
    let life = u64::try_from(life.saturating_add(LEEWAY_SECS)).unwrap_or(u64::MAX);
    life <= longest.as_secs()
}

/// The token in an `Authorization` header.
pub(super) fn bearer(header: &HeaderValue) -> Option<&str> {
    let (scheme, token) = header.to_str().ok()?.split_once(' ')?;
    let bearer = scheme.eq_ignore_ascii_case("bearer");
    bearer.then(|| token.trim())
}

pub(crate) struct Request<'a> {
    pub(crate) version: Version,
    pub(crate) headers: &'a HeaderMap,
    pub(crate) query: &'a str,
}

impl Request<'_> {
    /// Checks the token at the time `now` and reads what the client asks for. A token may be good
    /// for `longest`, the time for which the engine remembers its decisions, so that each one
    /// that is still good can be compared with them.
    pub(crate) fn read(
        &self,
        keys: &Keys,
        limits: &ShellLimits,
        longest: Duration,
        now: i64,
    ) -> Result<Arrival, Refusal> {
        let token = self.token().ok_or(Refusal::NO_TOKEN)?;
        let verified = keys.verify(&token, now)?;
        if !is_short(verified.validity, longest) {
            return Err(Refusal::TOO_LONG);
        }
        // Always there: the token was checked with it.
        let key = keys.get(&verified.issuer).ok_or(Refusal::NO_TOKEN)?.clone();
        let grants = self.allowed(verified.grants, limits)?;
        let mut arrival = Arrival {
            params: JoinParams {
                room: grants.video().room.clone(),
                grants,
                client: pb::ClientInfo::default(),
                auto_subscribe: true,
                auto_subscribe_data_track: false,
                adaptive_stream: false,
                reconnect: false,
                reconnect_reason: 0,
                disable_ice_lite: false,
                metadata: None,
                attributes: None,
                room_config: None,
                single_pc: false,
                add_track_requests: Vec::new(),
                publisher_offer: None,
                ice_servers: Vec::new(),
            },
            check: JoinCheck {
                issued_at: verified.validity.not_before,
                participant_sid: None,
            },
            key,
        };
        match self.version {
            Version::Rtc => self.read_query(&mut arrival, limits)?,
            Version::RtcV1 => self.read_join_request(&mut arrival, limits)?,
        }
        // The engine reports the client to the room and to webhooks. Its address is nobody's
        // business there.
        arrival.params.client.address = String::new();
        Ok(arrival)
    }

    fn token(&self) -> Option<String> {
        let header = self.headers.get(header::AUTHORIZATION);
        match header {
            Some(value) => bearer(value).map(ToOwned::to_owned),
            None => self.param("access_token"),
        }
    }

    /// The first parameter with this name, decoded. `None` for one that is no text.
    fn param(&self, name: &str) -> Option<String> {
        let mut pairs = self
            .query
            .split('&')
            .filter_map(|pair| pair.split_once('='));
        let (_, value) = pairs.find(|(key, _)| *key == name)?;
        let value = value.replace('+', " ");
        let value = percent_decode_str(&value).decode_utf8().ok()?;
        Some(value.into_owned())
    }

    fn flag(&self, name: &str) -> Option<bool> {
        self.param(name)
            .map(|value| value == "1" || value.eq_ignore_ascii_case("true"))
    }

    fn number(&self, name: &str) -> i32 {
        let value = self.param(name);
        value.and_then(|value| value.parse().ok()).unwrap_or(0)
    }

    /// What the token lets its bearer do in the one room it names. Rights for the server API are
    /// left out: a participant has no use for them.
    fn allowed(&self, grants: Grants, limits: &ShellLimits) -> Result<ClaimGrants, Refusal> {
        let video = grants.video.ok_or(Refusal::NO_TOKEN)?;
        // The room is the one in the token. A client may repeat it, and may not name another.
        let other_room = self.param("room").is_some_and(|room| room != video.room);
        if !video.room_join || video.room.is_empty() || other_room {
            return Err(Refusal::NO_JOIN);
        }
        // The same token will never do, so the client must not come back with it.
        if grants.identity.is_empty() {
            return Err(Refusal::denied("identity cannot be empty"));
        }
        if grants.identity.len() > MAX_NAME_IN_ROOM {
            return Err(Refusal::denied("identity length exceeds limits"));
        }
        if video.room.len() > MAX_NAME_IN_ROOM {
            return Err(Refusal::denied("room name length exceeds limits"));
        }
        participant(&grants.name, &grants.metadata, &grants.attributes, limits)?;
        Ok(ClaimGrants {
            identity: grants.identity,
            name: grants.name,
            kind: grants.kind,
            metadata: grants.metadata,
            attributes: Some(grants.attributes),
            video: Some(VideoGrant {
                room_join: true,
                room: video.room,
                can_publish: video.can_publish,
                can_subscribe: video.can_subscribe,
                can_publish_data: video.can_publish_data,
                can_publish_sources: video.can_publish_sources,
                can_update_own_metadata: video.can_update_own_metadata,
                can_subscribe_metrics: video.can_subscribe_metrics,
                hidden: video.hidden,
                recorder: video.recorder,
                agent: video.agent,
                ..Default::default()
            }),
            ..Default::default()
        })
    }

    fn read_query(&self, arrival: &mut Arrival, limits: &ShellLimits) -> Result<(), Refusal> {
        if let Some(text) = self.param("attributes").filter(|text| !text.is_empty()) {
            let attributes: HashMap<String, String> = from_base64(&text)
                .and_then(|json| serde_json::from_slice(&json).ok())
                .ok_or(Refusal::bad("cannot read attributes"))?;
            own_details(&mut arrival.params, String::new(), attributes, limits)?;
        }
        arrival.check.participant_sid = self.param("sid").filter(|sid| !sid.is_empty());
        let params = &mut arrival.params;
        params.client = self.client();
        params.auto_subscribe = self.flag("auto_subscribe").unwrap_or(true);
        params.adaptive_stream = self.flag("adaptive_stream").unwrap_or(false);
        params.disable_ice_lite = self.flag("disable_ice_lite").unwrap_or(false);
        params.reconnect = self.flag("reconnect").unwrap_or(false);
        params.reconnect_reason = self.number("reconnect_reason");
        Ok(())
    }

    fn read_join_request(
        &self,
        arrival: &mut Arrival,
        limits: &ShellLimits,
    ) -> Result<(), Refusal> {
        let text = self
            .param("join_request")
            .ok_or(Refusal::bad("join_request is required"))?;
        let request = join_request(&text, limits.join_request)?;
        let tracks = &request.add_track_requests;
        if tracks.iter().any(|t| t.encoded_len() > limits.track) {
            return Err(Unacceptable::Track.into());
        }
        let attributes = request.participant_attributes.into_iter().collect();
        own_details(&mut arrival.params, request.metadata, attributes, limits)?;
        let sid = request.participant_sid;
        arrival.check.participant_sid = Some(sid).filter(|sid| !sid.is_empty());
        let settings = request.connection_settings.unwrap_or_default();
        let params = &mut arrival.params;
        params.client = request.client_info.unwrap_or_default();
        params.auto_subscribe = settings.auto_subscribe;
        params.adaptive_stream = settings.adaptive_stream;
        params.disable_ice_lite = settings.disable_ice_lite;
        params.reconnect = request.reconnect;
        params.reconnect_reason = request.reconnect_reason;
        params.single_pc = true;
        params.add_track_requests = request.add_track_requests;
        params.publisher_offer = request.publisher_offer;
        Ok(())
    }

    fn client(&self) -> pb::ClientInfo {
        let text = |name| self.param(name).unwrap_or_default();
        // The client sends the name without the underscores that three of them have.
        let sdk = match text("sdk").to_ascii_uppercase().as_str() {
            "REACTNATIVE" => Sdk::ReactNative,
            "UNITYWEB" => Sdk::UnityWeb,
            "IOS" => Sdk::Swift,
            name => Sdk::from_str_name(name).unwrap_or(Sdk::Unknown),
        };
        let capabilities = text("capabilities");
        let capabilities = capabilities
            .split(',')
            .filter_map(|name| pb::client_info::Capability::from_str_name(name.trim()))
            .map(|capability| capability as i32)
            .collect();
        pb::ClientInfo {
            sdk: sdk as i32,
            version: text("version"),
            protocol: self.number("protocol"),
            os: text("os"),
            os_version: text("os_version"),
            device_model: text("device_model"),
            browser: text("browser"),
            browser_version: text("browser_version"),
            network: text("network"),
            client_protocol: self.number("client_protocol"),
            capabilities,
            ..Default::default()
        }
    }
}

/// Metadata and attributes that the client brings itself. That needs a right of its own.
fn own_details(
    params: &mut JoinParams,
    metadata: String,
    attributes: HashMap<String, String>,
    limits: &ShellLimits,
) -> Result<(), Refusal> {
    if metadata.is_empty() && attributes.is_empty() {
        return Ok(());
    }
    if !params.grants.video().can_update_own_metadata() {
        return Err(Refusal::denied(
            "permissions denied: cannot update metadata",
        ));
    }
    if attributes.keys().any(|key| is_kept_for_servers(key)) {
        return Err(Refusal::NOT_FOR_CLIENTS);
    }
    participant("", &metadata, &attributes, limits)?;
    // The engine adds them to those of the token, so it is the sum that has to fit.
    let there = params.grants.attributes.clone().unwrap_or_default();
    participant("", "", &merged(there, &attributes), limits)?;
    params.metadata = Some(metadata).filter(|metadata| !metadata.is_empty());
    params.attributes = Some(attributes).filter(|attributes| !attributes.is_empty());
    Ok(())
}
