//! The JSON form of LiveKit's messages, for the answers of the server API and for webhooks.
//!
//! It follows protobuf's JSON mapping: numbers of 64 bits are strings, and an enum is written by
//! its name. LiveKit uses the mapping in two ways, and its clients got used to both: see
//! [`Style`].

#![allow(
    deprecated,
    reason = "clients that read a field LiveKit has replaced still get it"
)]

use std::collections::HashMap;

use crabkit_proto as pb;
use pb::participant_info::{Kind, KindDetail, State};
use serde_json::{Map, Value};

/// How names and empty fields are written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Style {
    /// An answer of the server API: the names of the protocol file, and every field is there.
    Answer,
    /// A webhook: names in lowerCamelCase, and an empty field is left out.
    Webhook,
}

pub(crate) trait ToJson {
    fn to_json(&self, style: Style) -> Value;
}

/// `empty_timeout` as `emptyTimeout`.
pub(crate) fn camel(name: &str) -> String {
    let mut camel = String::with_capacity(name.len());
    let mut upper = false;
    for letter in name.chars() {
        if letter == '_' {
            upper = true;
        } else if upper {
            camel.push(letter.to_ascii_uppercase());
            upper = false;
        } else {
            camel.push(letter);
        }
    }
    camel
}

struct Object {
    style: Style,
    fields: Map<String, Value>,
}

impl Object {
    fn new(style: Style) -> Self {
        Self {
            style,
            fields: Map::new(),
        }
    }

    fn put(mut self, name: &str, value: Value, empty: bool) -> Self {
        match self.style {
            Style::Answer => {
                self.fields.insert(name.to_owned(), value);
            }
            Style::Webhook if empty => {}
            Style::Webhook => {
                self.fields.insert(camel(name), value);
            }
        }
        self
    }

    fn text(self, name: &str, value: &str) -> Self {
        self.put(name, value.into(), value.is_empty())
    }

    fn flag(self, name: &str, value: bool) -> Self {
        self.put(name, value.into(), !value)
    }

    /// A number of 32 bits.
    fn number(self, name: &str, value: impl Into<i64>) -> Self {
        let value: i64 = value.into();
        self.put(name, value.into(), value == 0)
    }

    /// A number of 64 bits. JavaScript would round it, so it is a string.
    fn long(self, name: &str, value: i64) -> Self {
        self.put(name, value.to_string().into(), value == 0)
    }

    fn choice(self, name: &str, number: i32, text: impl Fn(i32) -> Option<&'static str>) -> Self {
        self.put(name, choice(number, text), number == 0)
    }

    fn choices(
        self,
        name: &str,
        numbers: &[i32],
        text: impl Fn(i32) -> Option<&'static str>,
    ) -> Self {
        let values = numbers.iter().map(|number| choice(*number, &text));
        self.put(name, values.collect(), numbers.is_empty())
    }

    fn list<T: ToJson>(self, name: &str, items: &[T]) -> Self {
        let values = items.iter().map(|item| item.to_json(self.style)).collect();
        self.put(name, values, items.is_empty())
    }

    fn message<T: ToJson>(self, name: &str, message: Option<&T>) -> Self {
        let value = message.map_or(Value::Null, |message| message.to_json(self.style));
        self.put(name, value, message.is_none())
    }

    fn texts(self, name: &str, texts: &HashMap<String, String>) -> Self {
        let values = texts.iter().map(|(k, v)| (k.clone(), v.clone().into()));
        let values: Map<String, Value> = values.collect();
        self.put(name, values.into(), texts.is_empty())
    }

    fn done(self) -> Value {
        Value::Object(self.fields)
    }
}

/// The name of an enum value, or its number when a newer client sent one we do not know.
fn choice(number: i32, text: impl Fn(i32) -> Option<&'static str>) -> Value {
    text(number).map_or_else(|| number.into(), Into::into)
}

/// The function that names the values of an enum.
macro_rules! names {
    ($kind:ty) => {
        |number| {
            <$kind>::try_from(number)
                .ok()
                .map(|value| value.as_str_name())
        }
    };
}

impl ToJson for pb::Room {
    fn to_json(&self, style: Style) -> Value {
        Object::new(style)
            .text("sid", &self.sid)
            .text("name", &self.name)
            .number("empty_timeout", self.empty_timeout)
            .number("departure_timeout", self.departure_timeout)
            .number("max_participants", self.max_participants)
            .long("creation_time", self.creation_time)
            .long("creation_time_ms", self.creation_time_ms)
            // A password for a relay this server does not have. Nobody needs to see it.
            .text("turn_password", "")
            .list("enabled_codecs", &self.enabled_codecs)
            .text("metadata", &self.metadata)
            .number("num_participants", self.num_participants)
            .number("num_publishers", self.num_publishers)
            .flag("active_recording", self.active_recording)
            .message("version", self.version.as_ref())
            .done()
    }
}

impl ToJson for pb::Codec {
    fn to_json(&self, style: Style) -> Value {
        Object::new(style)
            .text("mime", &self.mime)
            .text("fmtp_line", &self.fmtp_line)
            .done()
    }
}

impl ToJson for pb::TimedVersion {
    fn to_json(&self, style: Style) -> Value {
        Object::new(style)
            .long("unix_micro", self.unix_micro)
            .number("ticks", self.ticks)
            .done()
    }
}

impl ToJson for pb::ParticipantInfo {
    fn to_json(&self, style: Style) -> Value {
        Object::new(style)
            .text("sid", &self.sid)
            .text("identity", &self.identity)
            .choice("state", self.state, names!(State))
            .list("tracks", &self.tracks)
            .text("metadata", &self.metadata)
            .long("joined_at", self.joined_at)
            .long("joined_at_ms", self.joined_at_ms)
            .text("name", &self.name)
            .number("version", self.version)
            .message("permission", self.permission.as_ref())
            .text("region", &self.region)
            .flag("is_publisher", self.is_publisher)
            .choice("kind", self.kind, names!(Kind))
            .texts("attributes", &self.attributes)
            .choice(
                "disconnect_reason",
                self.disconnect_reason,
                names!(pb::DisconnectReason),
            )
            .choices("kind_details", &self.kind_details, names!(KindDetail))
            // The engine has data tracks switched off, so there are none to describe.
            .list::<pb::TrackInfo>("data_tracks", &[])
            .number("client_protocol", self.client_protocol)
            .choices(
                "capabilities",
                &self.capabilities,
                names!(pb::client_info::Capability),
            )
            .done()
    }
}

impl ToJson for pb::ParticipantPermission {
    fn to_json(&self, style: Style) -> Value {
        Object::new(style)
            .flag("can_subscribe", self.can_subscribe)
            .flag("can_publish", self.can_publish)
            .flag("can_publish_data", self.can_publish_data)
            .choices(
                "can_publish_sources",
                &self.can_publish_sources,
                names!(pb::TrackSource),
            )
            .flag("hidden", self.hidden)
            .flag("recorder", self.recorder)
            .flag("can_update_metadata", self.can_update_metadata)
            .flag("agent", self.agent)
            .flag("can_subscribe_metrics", self.can_subscribe_metrics)
            .flag("can_manage_agent_session", self.can_manage_agent_session)
            .done()
    }
}

impl ToJson for pb::TrackInfo {
    fn to_json(&self, style: Style) -> Value {
        Object::new(style)
            .text("sid", &self.sid)
            .choice("type", self.r#type, names!(pb::TrackType))
            .text("name", &self.name)
            .flag("muted", self.muted)
            .number("width", self.width)
            .number("height", self.height)
            .flag("simulcast", self.simulcast)
            .flag("disable_dtx", self.disable_dtx)
            .choice("source", self.source, names!(pb::TrackSource))
            .list("layers", &self.layers)
            .text("mime_type", &self.mime_type)
            .text("mid", &self.mid)
            .list("codecs", &self.codecs)
            .flag("stereo", self.stereo)
            .flag("disable_red", self.disable_red)
            .choice("encryption", self.encryption, names!(pb::encryption::Type))
            .text("stream", &self.stream)
            .message("version", self.version.as_ref())
            .choices(
                "audio_features",
                &self.audio_features,
                names!(pb::AudioTrackFeature),
            )
            .choice(
                "backup_codec_policy",
                self.backup_codec_policy,
                names!(pb::BackupCodecPolicy),
            )
            .choices(
                "packet_trailer_features",
                &self.packet_trailer_features,
                names!(pb::PacketTrailerFeature),
            )
            .done()
    }
}

impl ToJson for pb::SimulcastCodecInfo {
    fn to_json(&self, style: Style) -> Value {
        Object::new(style)
            .text("mime_type", &self.mime_type)
            .text("mid", &self.mid)
            .text("cid", &self.cid)
            .list("layers", &self.layers)
            .choice(
                "video_layer_mode",
                self.video_layer_mode,
                names!(pb::video_layer::Mode),
            )
            .text("sdp_cid", &self.sdp_cid)
            .done()
    }
}

impl ToJson for pb::VideoLayer {
    fn to_json(&self, style: Style) -> Value {
        Object::new(style)
            .choice("quality", self.quality, names!(pb::VideoQuality))
            .number("width", self.width)
            .number("height", self.height)
            .number("bitrate", self.bitrate)
            .number("ssrc", self.ssrc)
            .number("spatial_layer", self.spatial_layer)
            .text("rid", &self.rid)
            .number("repair_ssrc", self.repair_ssrc)
            .done()
    }
}

impl ToJson for pb::ListRoomsResponse {
    fn to_json(&self, style: Style) -> Value {
        Object::new(style).list("rooms", &self.rooms).done()
    }
}

impl ToJson for pb::ListParticipantsResponse {
    fn to_json(&self, style: Style) -> Value {
        Object::new(style)
            .list("participants", &self.participants)
            .done()
    }
}

impl ToJson for pb::MuteRoomTrackResponse {
    fn to_json(&self, style: Style) -> Value {
        Object::new(style)
            .message("track", self.track.as_ref())
            .done()
    }
}

/// Answers that only say that it was done.
macro_rules! nothing_to_say {
    ($($answer:ty),+) => {
        $(impl ToJson for $answer {
            fn to_json(&self, style: Style) -> Value {
                Object::new(style).done()
            }
        })+
    };
}

nothing_to_say!(
    pb::DeleteRoomResponse,
    pb::RemoveParticipantResponse,
    pb::SendDataResponse
);

/// The fields for telephony, agents and recordings are not written: this engine reports none.
impl ToJson for pb::WebhookEvent {
    fn to_json(&self, style: Style) -> Value {
        Object::new(style)
            .text("event", &self.event)
            .message("room", self.room.as_ref())
            .message("participant", self.participant.as_ref())
            .message("track", self.track.as_ref())
            .text("id", &self.id)
            .long("created_at", self.created_at)
            .choice(
                "room_end_reason",
                self.room_end_reason,
                names!(pb::RoomEndReason),
            )
            .done()
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing, reason = "tests")]

    use serde_json::json;

    use super::*;

    #[test]
    fn a_name_loses_its_underscores() {
        for (name, expected) in [
            ("sid", "sid"),
            ("empty_timeout", "emptyTimeout"),
            ("creation_time_ms", "creationTimeMs"),
        ] {
            assert_eq!(camel(name), expected);
        }
    }

    #[test]
    fn an_answer_has_every_field_under_its_name_in_the_protocol() {
        let room = pb::Room {
            sid: "RM_1".into(),
            name: "design-review".into(),
            empty_timeout: 60,
            creation_time: 1_766_570_400,
            turn_password: "for-nobody".into(),
            enabled_codecs: vec![pb::Codec {
                mime: "audio/opus".into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        let expected = json!({
            "sid": "RM_1",
            "name": "design-review",
            "empty_timeout": 60,
            "departure_timeout": 0,
            "max_participants": 0,
            "creation_time": "1766570400",
            "creation_time_ms": "0",
            "turn_password": "",
            "enabled_codecs": [{ "mime": "audio/opus", "fmtp_line": "" }],
            "metadata": "",
            "num_participants": 0,
            "num_publishers": 0,
            "active_recording": false,
            "version": null,
        });
        assert_eq!(room.to_json(Style::Answer), expected);
    }

    #[test]
    fn a_webhook_has_only_what_is_there_in_lower_camel_case() {
        let event = pb::WebhookEvent {
            event: "participant_joined".into(),
            id: "EV_1".into(),
            created_at: 1_766_570_400,
            room: Some(pb::Room {
                name: "design-review".into(),
                num_participants: 2,
                turn_password: "for-nobody".into(),
                ..Default::default()
            }),
            participant: Some(pb::ParticipantInfo {
                sid: "PA_1".into(),
                identity: "rina".into(),
                state: State::Active as i32,
                kind: Kind::Egress as i32,
                joined_at_ms: 1_766_570_400_123,
                attributes: [("handRaised".to_owned(), "1".to_owned())].into(),
                permission: Some(pb::ParticipantPermission {
                    can_publish_sources: vec![pb::TrackSource::Microphone as i32, 999],
                    hidden: true,
                    ..Default::default()
                }),
                ..Default::default()
            }),
            ..Default::default()
        };
        let expected = json!({
            "event": "participant_joined",
            "id": "EV_1",
            "createdAt": "1766570400",
            "room": { "name": "design-review", "numParticipants": 2 },
            "participant": {
                "sid": "PA_1",
                "identity": "rina",
                "state": "ACTIVE",
                "kind": "EGRESS",
                "joinedAtMs": "1766570400123",
                "attributes": { "handRaised": "1" },
                "permission": { "canPublishSources": ["MICROPHONE", 999], "hidden": true },
            },
        });
        assert_eq!(event.to_json(Style::Webhook), expected);
    }

    #[test]
    fn a_track_says_its_kind_and_source_by_name() {
        let track = pb::TrackInfo {
            sid: "TR_1".into(),
            r#type: pb::TrackType::Video as i32,
            source: pb::TrackSource::ScreenShare as i32,
            ..Default::default()
        };
        let answer = pb::MuteRoomTrackResponse { track: Some(track) }.to_json(Style::Answer);
        assert_eq!(answer["track"]["type"], "VIDEO");
        assert_eq!(answer["track"]["source"], "SCREEN_SHARE");
        assert_eq!(answer["track"]["muted"], false);
        assert_eq!(answer["track"]["encryption"], "NONE");
        // The first value of an enum is written in an answer as well.
        let sound = pb::TrackInfo::default().to_json(Style::Answer);
        assert_eq!(sound["type"], "AUDIO");
    }
}
