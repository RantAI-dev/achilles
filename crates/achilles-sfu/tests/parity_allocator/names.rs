//! The names of the case files for the numbers and the enums of the port.

use std::cell::RefCell;

use achilles_sfu::streamallocator::{
    PublisherId, StreamAllocatorState, StreamState, TrackId, TrackKey,
};
use achilles_sfu::streamtrackermanager::TrackSource;
use serde_json::{Value, json};

use crate::common::values::list;

/// A case names its tracks and publishers, the port numbers them.
#[derive(Default)]
pub struct Names {
    tracks: RefCell<Vec<String>>,
    publishers: RefCell<Vec<String>>,
}

fn number(names: &RefCell<Vec<String>>, name: &Value) -> u64 {
    let name = name.as_str().unwrap_or_else(|| panic!("{name} is no name"));
    let mut names = names.borrow_mut();
    let at = names.iter().position(|known| known == name);
    let at = at.unwrap_or_else(|| {
        names.push(name.to_owned());
        names.len() - 1
    });
    at as u64
}

fn name(names: &RefCell<Vec<String>>, number: u64) -> Value {
    let at = usize::try_from(number).expect("a small number");
    let names = names.borrow();
    json!(names.get(at).unwrap_or_else(|| panic!("no name {number}")))
}

impl Names {
    /// Reads a track, `[id, instance]`.
    pub fn key(&self, value: &Value) -> TrackKey {
        let [id, instance] = list(value) else {
            panic!("{value} is no track");
        };
        TrackKey {
            id: TrackId(number(&self.tracks, id)),
            instance: instance
                .as_u64()
                .unwrap_or_else(|| panic!("{value} is no track")),
        }
    }

    pub fn key_value(&self, key: TrackKey) -> Value {
        let TrackKey { id, instance } = key;
        json!([self.track(id), instance])
    }

    pub fn track(&self, id: TrackId) -> Value {
        name(&self.tracks, id.0)
    }

    pub fn publisher_id(&self, value: &Value) -> PublisherId {
        PublisherId(number(&self.publishers, value))
    }

    pub fn publisher(&self, id: PublisherId) -> Value {
        name(&self.publishers, id.0)
    }
}

pub fn source(value: &Value) -> TrackSource {
    match value.as_str() {
        Some("camera") => TrackSource::Camera,
        Some("screen_share") => TrackSource::ScreenShare,
        _ => panic!("unknown source {value}"),
    }
}

pub fn source_name(source: TrackSource) -> &'static str {
    match source {
        TrackSource::Camera => "camera",
        TrackSource::ScreenShare => "screen_share",
        other => panic!("no case has a track of {other:?}"),
    }
}

pub fn state_name(state: StreamAllocatorState) -> &'static str {
    match state {
        StreamAllocatorState::Stable => "stable",
        StreamAllocatorState::Deficient => "deficient",
    }
}

pub fn stream_state_name(state: StreamState) -> &'static str {
    match state {
        StreamState::Inactive => "inactive",
        StreamState::Active => "active",
        StreamState::Paused => "paused",
    }
}
