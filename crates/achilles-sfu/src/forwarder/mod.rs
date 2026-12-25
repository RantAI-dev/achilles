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

// Rust port of pkg/sfu/forwarder.go:45-60, 248-509, 603-798, 889-905 and 1776-1828 at LiveKit
// v1.14.1 (8a74bad9). Changed: translated to Rust; differences: an error where Go panics, nothing
// is logged, the time is an argument, VP8 and Opus only.

//! Port of the allocation half of `pkg/sfu/forwarder.go`: which layer of a published track a
//! subscriber gets for the bandwidth there is. The half that rewrites packets is not here yet.
//!
//! A layer number that no table has makes Go panic. Here the call returns
//! [`ForwardError::Invalid`] and changes nothing.

mod allocate;
mod distance;
#[cfg(test)]
mod forwarder_tests;
#[cfg(test)]
mod limits_tests;
mod provisional;
#[cfg(test)]
mod state_tests;
#[cfg(test)]
mod transition_tests;
mod types;

pub use types::{
    ForwardError, ForwarderConfig, Kind, Mime, RefInfo, SenderReport, VIDEO_ALLOCATION_DEFAULT,
    VideoAllocation, VideoAllocationProvisional, VideoLayerMode, VideoPauseReason, VideoTransition,
};

use crate::buffer::{DEFAULT_MAX_LAYER_TEMPORAL, INVALID_LAYER, INVALID_LAYER_SPATIAL, VideoLayer};
use crate::packet::MonoNanos;
use crate::videolayerselector::temporallayerselector::Vp8;
use crate::videolayerselector::{BaseDebugState, Null, Simulcast, VideoLayerSelector};
use distance::get_distance_to_desired;

// forwarder.go:45-64, the constants this half reads
const TRANSITION_COST_SPATIAL: i32 = 10;

const RESUME_BEHIND_THRESHOLD_SECONDS: f64 = 0.2; // 200ms

// While a subscriber is acquiring its first layer and the requested (max) layer has not been
// seen on the wire yet, aim straight for the requested layer for this long instead of latching
// onto a lower layer that is detected first. Avoids a visible low -> high quality ramp,
// notably when the subscriber joined before the publisher started (so layers are detected, and
// `maxSeen` climbs, gradually). If the requested layer does not show up within this window the
// grace expires and forwarding falls back to the highest layer actually seen.
// See Forwarder.opportunisticAlloc / withinAcquireGraceLocked / MaybeExpireAcquireGrace.
const INITIAL_LAYER_ACQUISITION_GRACE: MonoNanos = 1_000_000_000;

// forwarder.go:248-293
#[derive(Debug)]
pub struct Forwarder {
    /// `None` is Go's `MimeTypeUnknown`, no codec determined yet.
    mime: Option<Mime>,
    clock_rate: u32,
    kind: Kind,
    skip_reference_ts: bool,
    disable_opportunistic_allocation: bool,
    enable_start_at_desired_quality: bool,

    muted: bool,
    pub_muted: bool,
    resume_behind_threshold: f64,

    // translation half: forwarder.go:257, 263-265, 267, 281, 290, 292: rtpStats, started,
    // preStartTime, startPending, extFirstTS, rtpMunger, packetTemporal, codecMunger
    acquire_deadline: MonoNanos, // initial-acquisition grace deadline, 0 = inactive
    last_ssrc: u32,
    last_reference_payload_type: i8,
    last_switch_ext_incoming_ts: u64,
    reference_layer_spatial: i32,
    dummy_start_ts_offset: u64,
    ref_infos: [RefInfo; 3],
    ref_video_layer_mode: VideoLayerMode,

    provisional: Option<VideoAllocationProvisional>,

    last_allocation: VideoAllocation,

    vls: VideoLayerSelector,
}

#[doc(hidden)]
#[derive(Debug, Clone, PartialEq)]
pub struct ForwarderDebugState {
    pub mime: Option<Mime>,
    pub clock_rate: u32,
    pub kind: Kind,
    pub skip_reference_ts: bool,
    pub disable_opportunistic_allocation: bool,
    pub enable_start_at_desired_quality: bool,
    pub muted: bool,
    pub pub_muted: bool,
    pub resume_behind_threshold: f64,
    /// 0 when there is none, as in Go.
    pub acquire_deadline: MonoNanos,
    pub last_ssrc: u32,
    pub last_reference_payload_type: i8,
    pub last_switch_ext_incoming_ts: u64,
    pub reference_layer_spatial: i32,
    pub dummy_start_ts_offset: u64,
    pub ref_infos: [RefInfo; 3],
    pub ref_video_layer_mode: VideoLayerMode,
    pub provisional: Option<VideoAllocationProvisional>,
    pub last_allocation: VideoAllocation,
    pub vls: BaseDebugState,
}

impl Forwarder {
    // forwarder.go:295-324, NewForwarder
    #[must_use]
    pub fn new(kind: Kind, cfg: ForwarderConfig) -> Self {
        let mut f = Self {
            mime: None,
            clock_rate: 0,
            kind,
            skip_reference_ts: cfg.skip_reference_ts,
            disable_opportunistic_allocation: cfg.disable_opportunistic_allocation,
            enable_start_at_desired_quality: cfg.enable_start_at_desired_quality,
            muted: false,
            pub_muted: false,
            resume_behind_threshold: 0.0,
            acquire_deadline: 0,
            last_ssrc: 0,
            last_reference_payload_type: -1,
            last_switch_ext_incoming_ts: 0,
            reference_layer_spatial: INVALID_LAYER_SPATIAL,
            dummy_start_ts_offset: 0,
            ref_infos: [RefInfo::default(); 3],
            ref_video_layer_mode: VideoLayerMode::Unused,
            provisional: None,
            last_allocation: VIDEO_ALLOCATION_DEFAULT,
            // translation half: forwarder.go:314 NewRTPMunger(logger)
            vls: VideoLayerSelector::Null(Null::new()),
            // translation half: forwarder.go:316 codecmunger.NewNull(logger)
        };

        if f.kind == Kind::Video {
            f.vls.set_max_temporal(DEFAULT_MAX_LAYER_TEMPORAL);
        }
        f.vls
            .set_enable_start_at_desired_quality(cfg.enable_start_at_desired_quality);
        f
    }

    // forwarder.go:326-344
    pub fn set_max_published_layer(&mut self, max_published_layer: i32, now: MonoNanos) -> bool {
        let existing_max_seen = self.vls.get_max_seen();
        if max_published_layer <= existing_max_seen.spatial {
            return false;
        }

        self.vls.set_max_seen_spatial(max_published_layer);
        if self.enable_start_at_desired_quality && !self.vls.get_current().is_valid() {
            // A (higher) layer just became available while nothing is being forwarded yet.
            // (Re)start the initial-acquisition grace so the target aims for the requested layer
            // instead of ramping up gradually as more layers are detected. See opportunisticAlloc.
            self.acquire_deadline = now.wrapping_add(INITIAL_LAYER_ACQUISITION_GRACE);
        }
        true
    }

    // forwarder.go:346-349
    /// Whether the initial-acquisition grace window is still open.
    fn within_acquire_grace_locked(&self, now: MonoNanos) -> bool {
        self.acquire_deadline != 0 && now < self.acquire_deadline
    }

    // forwarder.go:351-366
    /// Returns true once when the initial-acquisition grace has expired while the forwarder is
    /// still not streaming any layer. The caller should trigger a re-allocation so the target falls
    /// back from the requested layer to the highest layer actually seen, avoiding a stall if the
    /// requested layer never shows up. The deadline is cleared so it fires at most once.
    pub fn maybe_expire_acquire_grace(&mut self, now: MonoNanos) -> bool {
        if self.acquire_deadline == 0 || now < self.acquire_deadline {
            return false;
        }
        self.acquire_deadline = 0;
        self.enable_start_at_desired_quality = false;
        self.vls.set_enable_start_at_desired_quality(false);
        !self.vls.get_current().is_valid()
    }

    // forwarder.go:368-381
    /// Whether the layer lock state can change without an event, so the key frame requester has to
    /// keep polling it: an initial-acquisition grace deadline is armed. Go also says yes for the
    /// dependency descriptor selector, which is not ported.
    #[must_use]
    pub fn needs_periodic_sync_check(&self) -> bool {
        self.acquire_deadline != 0
    }

    // forwarder.go:383-395
    pub fn set_max_temporal_layer_seen(&mut self, max_temporal_layer_seen: i32) -> bool {
        let existing_max_seen = self.vls.get_max_seen();
        if max_temporal_layer_seen <= existing_max_seen.temporal {
            return false;
        }

        self.vls.set_max_seen_temporal(max_temporal_layer_seen);
        true
    }

    // forwarder.go:397-495, DetermineCodec, for VP8 without the dependency descriptor and Opus
    pub fn determine_codec(
        &mut self,
        mime: Mime,
        clock_rate: u32,
        video_layer_mode: VideoLayerMode,
    ) {
        if video_layer_mode == VideoLayerMode::OneSpatialLayerPerStreamIncompleteRtcpSr {
            self.skip_reference_ts = true;
        }

        self.mime = Some(mime);
        self.clock_rate = clock_rate;
        self.ref_video_layer_mode = video_layer_mode;

        match mime {
            Mime::Vp8 => {
                self.set_simulcast_selector();
                // translation half: forwarder.go:432 codecmunger.NewVP8FromOther(f.codecMunger, f.logger)
                self.vls
                    .set_temporal_layer_selector(Some(Box::new(Vp8::new())));
            }
            Mime::Opus => {}
        }
    }

    // forwarder.go:497-509
    /// Switches to the simulcast selector, keeping the selector state across a codec change.
    fn set_simulcast_selector(&mut self) {
        let vls = std::mem::replace(&mut self.vls, VideoLayerSelector::Null(Null::new()));
        self.vls = VideoLayerSelector::Simulcast(Simulcast::from_other(vls));
    }

    // forwarder.go:603-644
    pub fn mute(&mut self, muted: bool, is_subscribe_mutable: bool) -> bool {
        if self.muted == muted {
            return false;
        }

        // Do not mute when paused due to bandwidth limitation.
        // There are two issues
        //   1. Muting means probing cannot happen on this track.
        //   2. Muting also triggers notification to publisher about layers this forwarder needs.
        //      If this forwarder does not need any layer, publisher could turn off all layers.
        // So, muting could lead to not being able to restart the track.
        // To avoid that, ignore mute when paused due to bandwidth limitations.
        //
        // NOTE: The above scenario refers to mute getting triggered due
        // to video stream visibility changes. When a stream is paused, it is possible
        // that the receiver hides the video tile triggering subscription mute.
        // The work around here to ignore mute does ignore an intentional mute.
        // It could result in some bandwidth consumed for stream without visibility in
        // the case of intentional mute.
        if muted && !is_subscribe_mutable {
            return false;
        }

        self.muted = muted;

        // resync when muted so that sequence numbers do not jump on unmute
        if muted {
            self.resync_locked();
        }

        true
    }

    // forwarder.go:646-651
    #[must_use]
    pub fn is_muted(&self) -> bool {
        self.muted
    }

    // forwarder.go:653-669
    pub fn pub_mute(&mut self, pub_muted: bool) -> bool {
        if self.pub_muted == pub_muted {
            return false;
        }

        self.pub_muted = pub_muted;

        // resync when pub muted so that sequence numbers do not jump on unmute
        if pub_muted {
            self.resync_locked();
        }
        true
    }

    // forwarder.go:671-676
    #[must_use]
    pub fn is_pub_muted(&self) -> bool {
        self.pub_muted
    }

    // forwarder.go:678-683
    #[must_use]
    pub fn is_any_muted(&self) -> bool {
        self.muted || self.pub_muted
    }

    // forwarder.go:685-736
    pub fn set_max_spatial_layer(
        &mut self,
        spatial_layer: i32,
    ) -> Result<(bool, VideoLayer), ForwardError> {
        if self.kind == Kind::Audio {
            return Ok((false, INVALID_LAYER));
        }

        let existing_max = self.vls.get_max();
        if spatial_layer == existing_max.spatial {
            return Ok((false, existing_max));
        }

        let max_layer = VideoLayer {
            spatial: spatial_layer,
            ..existing_max
        };
        if self.disable_opportunistic_allocation
            || self.vls.get_target().spatial != INVALID_LAYER_SPATIAL
            || self.is_deficient_locked()
            || self.last_allocation.pause_reason == VideoPauseReason::Muted
            || self.last_allocation.pause_reason == VideoPauseReason::PubMuted
        {
            self.vls.set_max_spatial(spatial_layer);
            return Ok((true, max_layer));
        }

        let mut alloc = self.last_allocation;

        // bitrates are not known
        alloc.bandwidth_requested = 0;
        alloc.bandwidth_delta = 0;
        alloc.bitrates = [[0; 4]; 3];

        alloc.target_layer = max_layer;
        alloc.request_layer_spatial = max_layer.spatial;
        alloc.max_layer = max_layer;

        alloc.distance_to_desired = get_distance_to_desired(
            self.muted,
            self.pub_muted,
            self.vls.get_max_seen(),
            &[],
            &alloc.bitrates,
            alloc.target_layer,
            max_layer,
        )?;

        // Go sets it before the distance; here an error changes nothing
        self.vls.set_max_spatial(spatial_layer);
        self.update_allocation(alloc);
        Ok((true, self.vls.get_max()))
    }

    // forwarder.go:738-754
    pub fn set_max_temporal_layer(&mut self, temporal_layer: i32) -> (bool, VideoLayer) {
        if self.kind == Kind::Audio {
            return (false, INVALID_LAYER);
        }

        let existing_max = self.vls.get_max();
        if temporal_layer == existing_max.temporal {
            return (false, existing_max);
        }

        self.vls.set_max_temporal(temporal_layer);
        (true, self.vls.get_max())
    }

    // forwarder.go:756-761
    #[must_use]
    pub fn max_layer(&self) -> VideoLayer {
        self.vls.get_max()
    }

    // forwarder.go:763-768
    #[must_use]
    pub fn current_layer(&self) -> VideoLayer {
        self.vls.get_current()
    }

    // forwarder.go:770-775
    #[must_use]
    pub fn target_layer(&self) -> VideoLayer {
        self.vls.get_target()
    }

    // forwarder.go:777-798
    #[must_use]
    pub fn get_max_subscribed_spatial(&self) -> i32 {
        let mut layer = INVALID_LAYER_SPATIAL; // covers muted case
        if !self.muted {
            // If current is higher, mark the current layer as max subscribed layer
            // to prevent the current layer from stopping before forwarder switches
            // to the new and lower max layer,
            layer = self
                .vls
                .get_max()
                .spatial
                .max(self.vls.get_current().spatial);

            // if reference layer is higher, hold there until an RTCP Sender Report from
            // publisher is available as that is used for reference time stamp between layers.
            let has_sender_report = usize::try_from(self.reference_layer_spatial)
                .ok()
                .and_then(|spatial| self.ref_infos.get(spatial))
                .is_some_and(|ref_info| ref_info.sender_report.is_some());
            if self.reference_layer_spatial != INVALID_LAYER_SPATIAL
                && layer < self.reference_layer_spatial
                && !has_sender_report
            {
                layer = self.reference_layer_spatial;
            }
        }

        layer
    }

    // forwarder.go:889-891
    fn is_deficient_locked(&self) -> bool {
        self.last_allocation.is_deficient
    }

    // forwarder.go:893-898
    #[must_use]
    pub fn is_deficient(&self) -> bool {
        self.is_deficient_locked()
    }

    // forwarder.go:900-905
    #[must_use]
    pub fn pause_reason(&self) -> VideoPauseReason {
        self.last_allocation.pause_reason
    }

    // forwarder.go:1776-1783
    fn set_target_layer(&mut self, target_layer: VideoLayer, request_layer_spatial: i32) {
        self.vls.set_target(target_layer);
        if target_layer.is_valid() {
            self.vls.set_request_spatial(request_layer_spatial);
        } else {
            self.vls.set_request_spatial(INVALID_LAYER_SPATIAL);
        }
    }

    // forwarder.go:1785-1790
    pub fn resync(&mut self) {
        self.resync_locked();
    }

    // forwarder.go:1792-1801. The descriptor forwarder it also resyncs is not ported.
    fn resync_locked(&mut self) {
        self.vls.set_current(INVALID_LAYER);
        self.last_ssrc = 0;
        if self.pub_muted {
            self.resume_behind_threshold = RESUME_BEHIND_THRESHOLD_SECONDS;
        }
    }

    // forwarder.go:1803-1808
    /// Returns whether the current layer is the requested one, and the requested layer.
    #[must_use]
    pub fn check_sync(&self) -> (bool, i32) {
        self.vls.check_sync()
    }

    // forwarder.go:1810-1828
    pub fn restart(&mut self) {
        self.resync_locked();
        self.set_target_layer(INVALID_LAYER, INVALID_LAYER_SPATIAL);
        self.reference_layer_spatial = INVALID_LAYER_SPATIAL;
        self.last_reference_payload_type = -1;
        // The next source switch re-derives the offset from the new reference layer's raw timestamp,
        // so that it maps onto the downtrack's existing timeline (extExpectedTS). Keeping the old
        // offset would fold it into the new one and shift every later switch by the old value.
        self.dummy_start_ts_offset = 0;

        self.ref_infos = [RefInfo::default(); 3];
        self.last_switch_ext_incoming_ts = 0;
        self.ref_video_layer_mode = VideoLayerMode::Unused;
    }

    /// Stands for a packet in the recorded cases: the selector sets the current layer when it
    /// forwards one.
    #[doc(hidden)]
    pub fn set_current_layer_for_test(&mut self, layer: VideoLayer) {
        self.vls.set_current(layer);
    }

    #[doc(hidden)]
    #[must_use]
    pub fn debug_state(&self) -> ForwarderDebugState {
        ForwarderDebugState {
            mime: self.mime,
            clock_rate: self.clock_rate,
            kind: self.kind,
            skip_reference_ts: self.skip_reference_ts,
            disable_opportunistic_allocation: self.disable_opportunistic_allocation,
            enable_start_at_desired_quality: self.enable_start_at_desired_quality,
            muted: self.muted,
            pub_muted: self.pub_muted,
            resume_behind_threshold: self.resume_behind_threshold,
            acquire_deadline: self.acquire_deadline,
            last_ssrc: self.last_ssrc,
            last_reference_payload_type: self.last_reference_payload_type,
            last_switch_ext_incoming_ts: self.last_switch_ext_incoming_ts,
            reference_layer_spatial: self.reference_layer_spatial,
            dummy_start_ts_offset: self.dummy_start_ts_offset,
            ref_infos: self.ref_infos,
            ref_video_layer_mode: self.ref_video_layer_mode,
            provisional: self.provisional.clone(),
            last_allocation: self.last_allocation,
            vls: self.vls.debug_state(),
        }
    }
}
