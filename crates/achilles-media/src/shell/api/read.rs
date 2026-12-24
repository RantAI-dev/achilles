//! The requests of the server API, from JSON.
//!
//! As protobuf's JSON mapping wants it: a name in lowerCamelCase or as in the protocol file, a
//! number also as a string, an enum by name or by number, bytes in base64. An absent field and
//! `null` are the empty value, and a field we do not know is ignored.

use std::collections::HashMap;

use base64ct::{Base64Unpadded, Encoding};
use bytes::Bytes;
use crabkit_proto as pb;
use serde_json::{Map, Number, Value};

use crate::shell::json::camel;

/// The request is not JSON, or a field has the wrong type.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Malformed;

pub(super) trait FromJson: Sized {
    fn from_fields(fields: &mut Fields) -> Result<Self, Malformed>;

    fn from_json(json: &[u8]) -> Result<Self, Malformed> {
        let fields = serde_json::from_slice(json).map_err(|_| Malformed)?;
        Self::from_fields(&mut Fields(fields))
    }
}

/// A JSON object. Each field is taken out once.
pub(super) struct Fields(Map<String, Value>);

impl Fields {
    /// `name` is the one in the protocol file.
    fn take(&mut self, name: &str) -> Option<Value> {
        let value = self.0.remove(&camel(name)).or_else(|| self.0.remove(name));
        value.filter(|value| !value.is_null())
    }

    fn text(&mut self, name: &str) -> Result<String, Malformed> {
        self.take(name).map_or_else(|| Ok(String::new()), text)
    }

    fn flag(&mut self, name: &str) -> Result<bool, Malformed> {
        match self.take(name) {
            None => Ok(false),
            Some(value) => value.as_bool().ok_or(Malformed),
        }
    }

    fn number(&mut self, name: &str) -> Result<u32, Malformed> {
        let number = match self.take(name) {
            None => return Ok(0),
            Some(Value::Number(number)) => number,
            Some(Value::String(text)) => text.parse::<Number>().map_err(|_| Malformed)?,
            Some(_) => return Err(Malformed),
        };
        let number = number.as_u64().and_then(|number| number.try_into().ok());
        number.ok_or(Malformed)
    }

    fn list(&mut self, name: &str) -> Result<Vec<Value>, Malformed> {
        match self.take(name) {
            None => Ok(Vec::new()),
            Some(Value::Array(values)) => Ok(values),
            Some(_) => Err(Malformed),
        }
    }

    fn texts(&mut self, name: &str) -> Result<Vec<String>, Malformed> {
        self.list(name)?.into_iter().map(text).collect()
    }

    fn pairs(&mut self, name: &str) -> Result<HashMap<String, String>, Malformed> {
        let Some(Fields(pairs)) = self.message(name)? else {
            return Ok(HashMap::new());
        };
        let pairs = pairs
            .into_iter()
            .map(|(key, value)| text(value).map(|value| (key, value)));
        pairs.collect()
    }

    fn message(&mut self, name: &str) -> Result<Option<Fields>, Malformed> {
        match self.take(name) {
            None => Ok(None),
            Some(Value::Object(fields)) => Ok(Some(Fields(fields))),
            Some(_) => Err(Malformed),
        }
    }

    /// Base64 with the usual letters or with those for addresses, padded or not.
    fn bytes(&mut self, name: &str) -> Result<Bytes, Malformed> {
        let text = self.text(name)?.replace('-', "+").replace('_', "/");
        let bytes = Base64Unpadded::decode_vec(text.trim_end_matches('='));
        bytes.map(Bytes::from).map_err(|_| Malformed)
    }
}

fn text(value: Value) -> Result<String, Malformed> {
    match value {
        Value::String(text) => Ok(text),
        _ => Err(Malformed),
    }
}

fn choice(value: &Value, named: impl Fn(&str) -> Option<i32>) -> Result<i32, Malformed> {
    let number = match value {
        Value::String(name) => named(name),
        value => value.as_i64().and_then(|number| number.try_into().ok()),
    };
    number.ok_or(Malformed)
}

impl FromJson for pb::CreateRoomRequest {
    fn from_fields(fields: &mut Fields) -> Result<Self, Malformed> {
        Ok(Self {
            name: fields.text("name")?,
            empty_timeout: fields.number("empty_timeout")?,
            departure_timeout: fields.number("departure_timeout")?,
            max_participants: fields.number("max_participants")?,
            metadata: fields.text("metadata")?,
            sync_streams: fields.flag("sync_streams")?,
            // Only whether they are there: the server refuses them.
            egress: fields.message("egress")?.map(|_| pb::RoomEgress::default()),
            agents: vec![pb::RoomAgentDispatch::default(); fields.list("agents")?.len().min(1)],
            ..Self::default()
        })
    }
}

impl FromJson for pb::ListRoomsRequest {
    fn from_fields(fields: &mut Fields) -> Result<Self, Malformed> {
        Ok(Self {
            names: fields.texts("names")?,
        })
    }
}

impl FromJson for pb::DeleteRoomRequest {
    fn from_fields(fields: &mut Fields) -> Result<Self, Malformed> {
        Ok(Self {
            room: fields.text("room")?,
        })
    }
}

impl FromJson for pb::ListParticipantsRequest {
    fn from_fields(fields: &mut Fields) -> Result<Self, Malformed> {
        Ok(Self {
            room: fields.text("room")?,
        })
    }
}

impl FromJson for pb::RoomParticipantIdentity {
    fn from_fields(fields: &mut Fields) -> Result<Self, Malformed> {
        Ok(Self {
            room: fields.text("room")?,
            identity: fields.text("identity")?,
            ..Self::default()
        })
    }
}

impl FromJson for pb::MuteRoomTrackRequest {
    fn from_fields(fields: &mut Fields) -> Result<Self, Malformed> {
        Ok(Self {
            room: fields.text("room")?,
            identity: fields.text("identity")?,
            track_sid: fields.text("track_sid")?,
            muted: fields.flag("muted")?,
        })
    }
}

impl FromJson for pb::UpdateParticipantRequest {
    fn from_fields(fields: &mut Fields) -> Result<Self, Malformed> {
        let permission = fields.message("permission")?;
        Ok(Self {
            room: fields.text("room")?,
            identity: fields.text("identity")?,
            metadata: fields.text("metadata")?,
            permission: permission
                .map(|mut fields| FromJson::from_fields(&mut fields))
                .transpose()?,
            name: fields.text("name")?,
            attributes: fields.pairs("attributes")?,
        })
    }
}

impl FromJson for pb::ParticipantPermission {
    #[allow(
        deprecated,
        reason = "a caller may still set what LiveKit has replaced"
    )]
    fn from_fields(fields: &mut Fields) -> Result<Self, Malformed> {
        let source = |name: &str| pb::TrackSource::from_str_name(name).map(|source| source as i32);
        let sources = fields.list("can_publish_sources")?;
        let sources = sources.iter().map(|value| choice(value, source));
        Ok(Self {
            can_publish_sources: sources.collect::<Result<_, _>>()?,
            can_subscribe: fields.flag("can_subscribe")?,
            can_publish: fields.flag("can_publish")?,
            can_publish_data: fields.flag("can_publish_data")?,
            hidden: fields.flag("hidden")?,
            recorder: fields.flag("recorder")?,
            can_update_metadata: fields.flag("can_update_metadata")?,
            agent: fields.flag("agent")?,
            can_subscribe_metrics: fields.flag("can_subscribe_metrics")?,
            can_manage_agent_session: fields.flag("can_manage_agent_session")?,
        })
    }
}

impl FromJson for pb::SendDataRequest {
    #[allow(deprecated, reason = "a caller may still name the receivers by sid")]
    fn from_fields(fields: &mut Fields) -> Result<Self, Malformed> {
        use pb::data_packet::Kind;
        let kind = |name: &str| Kind::from_str_name(name).map(|kind| kind as i32);
        let topic = fields.take("topic").map(text).transpose()?;
        Ok(Self {
            room: fields.text("room")?,
            data: fields.bytes("data")?,
            kind: fields
                .take("kind")
                .map_or(Ok(0), |value| choice(&value, kind))?,
            destination_sids: fields.texts("destination_sids")?,
            destination_identities: fields.texts("destination_identities")?,
            topic,
            nonce: fields.bytes("nonce")?,
        })
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "tests")]

    use serde_json::json;

    use super::*;

    fn read<T: FromJson>(json: &Value) -> Result<T, Malformed> {
        T::from_json(json.to_string().as_bytes())
    }

    #[test]
    fn both_spellings_of_a_name_are_read_and_numbers_may_be_strings() {
        let expected = pb::CreateRoomRequest {
            name: "design-review".into(),
            empty_timeout: 60,
            departure_timeout: 20,
            max_participants: 100,
            ..Default::default()
        };
        for request in [
            json!({ "name": "design-review", "emptyTimeout": 60, "departureTimeout": 20, "maxParticipants": 100 }),
            json!({ "name": "design-review", "empty_timeout": "60", "departure_timeout": "20", "max_participants": 100 }),
        ] {
            assert_eq!(read(&request), Ok(expected.clone()));
        }
    }

    #[test]
    fn an_unknown_field_is_ignored_and_null_is_empty() {
        let request = json!({ "room": "design-review", "identity": null, "revokeTokenTs": "7", "newer": [1] });
        let expected = pb::RoomParticipantIdentity {
            room: "design-review".into(),
            ..Default::default()
        };
        assert_eq!(read(&request), Ok(expected));
    }

    #[test]
    fn an_enum_is_read_by_name_and_by_number() {
        let request = json!({
            "room": "design-review",
            "permission": { "canPublish": true, "canPublishSources": ["MICROPHONE", 1] },
            "attributes": { "role": "guest" },
        });
        let read: pb::UpdateParticipantRequest = read(&request).unwrap();
        let permission = read.permission.unwrap();
        assert!(permission.can_publish && !permission.can_subscribe);
        let sources = [pb::TrackSource::Microphone, pb::TrackSource::Camera];
        assert_eq!(
            permission.can_publish_sources,
            sources.map(|source| source as i32)
        );
        assert_eq!(read.attributes, [("role".into(), "guest".into())].into());
    }

    #[test]
    fn bytes_are_read_from_every_form_of_base64() {
        for text in ["+/8=", "+/8", "-_8=", "-_8"] {
            let request = json!({ "data": text, "kind": "LOSSY", "topic": "" });
            let read: pb::SendDataRequest = read(&request).unwrap();
            assert_eq!(read.data.as_ref(), [0xfb, 0xff], "{text}");
            assert_eq!(read.kind, pb::data_packet::Kind::Lossy as i32);
            assert_eq!(read.topic.as_deref(), Some(""), "named, though empty");
        }
    }

    #[test]
    fn a_field_of_the_wrong_type_is_an_error() {
        for request in [
            json!([]),
            json!({ "name": 7 }),
            json!({ "emptyTimeout": -1 }),
            json!({ "emptyTimeout": 1.5 }),
            json!({ "emptyTimeout": "soon" }),
            json!({ "emptyTimeout": 4_294_967_296_u64 }),
            json!({ "syncStreams": "yes" }),
            json!({ "agents": {} }),
        ] {
            let read = read::<pb::CreateRoomRequest>(&request);
            assert_eq!(read, Err(Malformed), "{request}");
        }
        for request in [
            json!({ "kind": "SOMETIMES" }),
            json!({ "data": "not base64!" }),
            json!({ "destinationIdentities": "rina" }),
        ] {
            let read = read::<pb::SendDataRequest>(&request);
            assert_eq!(read, Err(Malformed), "{request}");
        }
        assert_eq!(
            pb::DeleteRoomRequest::from_json(b"{\"room\":"),
            Err(Malformed)
        );
    }
}
