// Copyright 2023 LiveKit, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Rust port of pkg/sfu/streamallocator/streamstateupdate.go at LiveKit v1.14.1 (8a74bad9). Changed:
// translated to Rust; differences none.

//! Which streams became active or paused, for the message to the subscriber.
//!
//! Left out because only log lines use it: `StreamState.String` (`:33-44`).

use super::engine::{PublisherId, TrackId};
use super::track::Track;

// streamstateupdate.go:25-31
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum StreamState {
    #[default]
    Inactive,
    Active,
    Paused,
}

// streamstateupdate.go:48-52
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamStateInfo {
    /// The publisher, Go's `ParticipantID`.
    pub participant_id: PublisherId,
    pub track_id: TrackId,
    pub state: StreamState,
}

// streamstateupdate.go:54-60
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct StreamStateUpdate {
    pub stream_states: Vec<StreamStateInfo>,
}

impl StreamStateUpdate {
    // streamstateupdate.go:62-79
    pub(super) fn handle_streaming_change(&mut self, track: &Track, stream_state: StreamState) {
        match stream_state {
            // inactive is not a notification, could get into this state because of mute
            StreamState::Inactive => {}
            StreamState::Active | StreamState::Paused => {
                self.stream_states.push(StreamStateInfo {
                    participant_id: track.publisher_id(),
                    track_id: track.key().id,
                    state: stream_state,
                });
            }
        }
    }

    // streamstateupdate.go:81-83
    pub(super) fn is_empty(&self) -> bool {
        self.stream_states.is_empty()
    }
}
