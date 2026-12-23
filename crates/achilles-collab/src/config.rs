//! Every tunable of the document sockets and rooms (W4-3 PR B, plan items 9 to 21). The defaults
//! are the plan's numbers; the tests lower the caps they exercise.

use std::time::Duration;

/// Limits and timings of the room manager and the document socket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CollabConfig {
    /// Largest binary message of a socket, tag and generation included (item 10). The server sets
    /// it from `ACHILLES_CRDT_MAX_FRAME_BYTES`.
    pub max_frame_bytes: usize,
    /// Bytes one socket's outbound queue may hold (item 14).
    pub outbound_queue_bytes: usize,
    /// Frames a socket may hand to its room before it stops reading (item 14).
    pub inbound_frames: usize,
    /// A socket that receives nothing for this long closes with 4408 (item 14).
    pub idle_timeout: Duration,
    /// The first frame must be the auth frame within this long (item 9).
    pub auth_timeout: Duration,
    /// The HELLO frame must follow the auth frame within this long (item 9).
    pub hello_timeout: Duration,
    /// Frames per second a socket may send, averaged (item 10).
    pub frame_rate_per_sec: u32,
    /// Frames a socket may send at once beyond the rate (item 10).
    pub frame_rate_burst: u32,
    /// Bytes per second a socket may send, averaged (item 10).
    pub byte_rate_per_sec: u64,
    /// Bytes a socket may send at once beyond the rate (item 10).
    pub byte_rate_burst: u64,
    /// The shortest gap between two awareness broadcasts of one member (item 10).
    pub awareness_interval: Duration,
    /// The largest awareness payload (item 10).
    pub awareness_max_bytes: usize,
    /// Open rooms the manager holds at once (item 15).
    pub max_rooms: usize,
    /// The open rooms one organization may hold of `max_rooms`. A value above `max_rooms` is
    /// clamped to it; joining a room that is already open never counts against it.
    pub max_rooms_per_org: usize,
    /// Estimated document bytes, times `memory_multiple`, the manager holds at once (items 15, 21).
    pub byte_cap: u64,
    /// How many times its estimated document bytes a room counts against `byte_cap` (item 21).
    pub memory_multiple: u64,
    /// The percentage of `byte_cap` one organization may hold (item 15). `>` is refused, reaching
    /// it exactly is allowed.
    pub org_share_percent: u64,
    /// How long a room with no member stays open before it checkpoints and drops (item 16).
    pub join_grace: Duration,
    /// How often every member is checked again against the access check (item 17).
    pub revalidate_interval: Duration,
    /// Frames that cause a 4400 or a 4413 on one asset before a user may not join it (item 20).
    pub strike_limit: u32,
    /// The window the strikes are counted in (item 20).
    pub strike_window: Duration,
    /// How long a user with `strike_limit` strikes is refused a join (item 20).
    pub strike_ban: Duration,
    /// A `RoomStore` call that takes longer is an error (item 13).
    pub store_timeout: Duration,
    /// Checkpoints that run at once (item 16).
    pub checkpoint_concurrency: usize,
    /// Access checks in flight across the whole process, interval and rechecks alike:
    /// the database pool is smaller than an unbounded fan-out of rooms would drain.
    pub access_check_concurrency: usize,
    /// How long shutdown waits for pending checkpoints (item 16).
    pub shutdown_checkpoint_wait: Duration,
    /// Room loads that run at once (item 15).
    pub room_load_concurrency: usize,
    /// Closed sockets that wait for the client's own close at once. One more is dropped right away.
    pub max_lingering: usize,
    /// Heavy updates applied at once, over all people and documents. At least 1.
    pub apply_slots: usize,
}

const MIB: usize = 1024 * 1024;

impl Default for CollabConfig {
    fn default() -> Self {
        Self {
            max_frame_bytes: MIB,
            outbound_queue_bytes: 4 * MIB,
            inbound_frames: 32,
            idle_timeout: Duration::from_secs(90),
            auth_timeout: Duration::from_secs(10),
            hello_timeout: Duration::from_secs(10),
            frame_rate_per_sec: 60,
            frame_rate_burst: 120,
            byte_rate_per_sec: 2 * MIB as u64,
            byte_rate_burst: 4 * MIB as u64,
            awareness_interval: Duration::from_millis(100),
            awareness_max_bytes: 4096,
            max_rooms: 1000,
            max_rooms_per_org: 500,
            byte_cap: 1024 * MIB as u64,
            memory_multiple: 8,
            org_share_percent: 50,
            join_grace: Duration::from_secs(5),
            revalidate_interval: Duration::from_secs(60),
            strike_limit: 3,
            strike_window: Duration::from_secs(5 * 60),
            strike_ban: Duration::from_secs(5 * 60),
            store_timeout: Duration::from_secs(10),
            checkpoint_concurrency: 2,
            access_check_concurrency: 8,
            shutdown_checkpoint_wait: Duration::from_secs(10),
            room_load_concurrency: 4,
            max_lingering: 1000,
            apply_slots: apply_slots_for(
                std::thread::available_parallelism().map_or(1, std::num::NonZeroUsize::get),
            ),
        }
    }
}

/// Half the cores stay free for everything else the server does.
fn apply_slots_for(cores: usize) -> usize {
    (cores / 2).max(1)
}

#[cfg(test)]
mod tests {
    use super::apply_slots_for;

    #[test]
    fn half_the_cores_apply_heavy_updates_and_one_core_still_does() {
        assert_eq!(apply_slots_for(1), 1);
        assert_eq!(apply_slots_for(2), 1);
        assert_eq!(apply_slots_for(3), 1);
        assert_eq!(apply_slots_for(16), 8);
    }
}
