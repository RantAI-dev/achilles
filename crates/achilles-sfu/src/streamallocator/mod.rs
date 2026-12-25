//! Port of `pkg/sfu/streamallocator`: decides, for one subscriber connection, which layer of each
//! subscribed video the subscriber gets for the capacity the estimate reports, when to probe for
//! more, and when a track is paused or resumed.
//!
//! Go runs one goroutine that drains a queue of events, one that sends a ping at an interval, and
//! the one of the prober. Here [`StreamAllocator::next_wake_up`] says when the next of these would
//! do something and [`StreamAllocator::process`] does it.
//!
//! # Differences from LiveKit
//!
//! - D-2: tracks are kept in the order they were added and every sort is stable. Go walks a map, in
//!   an order that changes from run to run, and its sort is not stable.
//! - D-6: a track whose forwarder is not there or answers `Invalid` is skipped and counted in
//!   [`Counters`]. Go panics.
//! - D-7: the time is an argument and nothing is logged.
//! - D-12: the engine hands over a REMB once per connection, see [`StreamAllocator::on_remb`].
//! - D-14: a ping and a wake-up of the prober at the same instant run in this order. Go picks one.
//!
//! # Left out
//!
//! - Transport feedback and the interceptor of the estimate on the sending side
//!   (`streamallocator.go:307-312`, `:472-486`, `:716-723`): the engine gets REMB
//! - `IsBWEEnabled` and `BWEType` (`:579-597`): the down track asks them which header extensions to
//!   write (`downtrack.go:861-862`), which the engine decides. So
//!   `disable_estimation_unmanaged_tracks` acts only where the allocator itself reads it
//! - The probe mode `media` (`:1339-1354`): LiveKit's default is `padding`.
//!   [`StreamAllocator::new`] answers with an error for it
//! - The log lines and the `String` methods, also the sums that only a log line reads
//! - The mutex and the shadow copy of the track list (`:1384-1389`, `:1436-1441`), which exist for
//!   Go's threads. The stop flag stays: it keeps the pings, the queue and a second `stop` still

mod allocate;
#[cfg(test)]
mod allocation_tests;
mod engine;
mod event;
mod handlers;
#[cfg(test)]
mod probe_tests;
#[cfg(test)]
mod sorter_tests;
#[cfg(test)]
mod state_tests;
#[allow(
    clippy::module_inception,
    reason = "one module per Go file, and the Go file has the name of its folder"
)]
mod streamallocator;
mod streamstateupdate;
#[cfg(test)]
mod test_support;
mod track;

pub use engine::{EngineAccess, LayerSnapshot, ProbeWrite, PublisherId, TrackId, TrackKey};
pub use event::Event;
pub use streamallocator::{
    AllocatorOutput, ConfigError, Counters, PING_LONG, PING_SHORT, ProbeMode, StateChange,
    StreamAllocator, StreamAllocatorConfig, StreamAllocatorDebugState, StreamAllocatorState,
};
pub use streamstateupdate::{StreamState, StreamStateInfo, StreamStateUpdate};
pub use track::{AddTrackParams, TrackDebugState};
