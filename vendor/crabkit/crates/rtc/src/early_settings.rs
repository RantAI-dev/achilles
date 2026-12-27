//! `UpdateTrackSettings` for tracks the participant has not subscribed to yet: kept by track sid
//! and applied when the subscription happens. They never cause a subscription.

use std::time::Instant;

use crabkit_proto as pb;

use crate::engine::Engine;
use crate::state::{MAX_WANTED, Pid, TrackKey};

impl Engine {
    /// Keep `s` for `sid` until `sub` subscribes to it (the latest per track wins).
    pub(crate) fn keep_track_settings(&mut self, sub: Pid, sid: &str, s: &pb::UpdateTrackSettings) {
        let Some(p) = self.parts.get_mut(&sub) else { return };
        if p.early_settings.len() < MAX_WANTED || p.early_settings.contains_key(sid) {
            // without the request's sids: every entry would hold the whole list
            p.early_settings.insert(sid.to_owned(), pb::UpdateTrackSettings { track_sids: Vec::new(), ..*s });
        }
    }

    /// `sub` just subscribed to `key`: apply what it asked for before.
    pub(crate) fn apply_early_settings(&mut self, sub: Pid, key: TrackKey, sid: &str, now: Instant) {
        let Some(s) = self.parts.get_mut(&sub).and_then(|p| p.early_settings.remove(sid)) else { return };
        self.update_track_settings(sub, key, &s);
        // not on the next tick: the first packets would come from the default layer
        self.flush_track_settings(sub, now);
    }

    /// Track `sid` is no longer in `room`.
    pub(crate) fn forget_early_settings(&mut self, room: &str, sid: &str) {
        let Some(r) = self.rooms.get(room) else { return };
        for pid in &r.participants {
            if let Some(p) = self.parts.get_mut(pid) {
                p.early_settings.remove(sid);
            }
        }
    }
}
