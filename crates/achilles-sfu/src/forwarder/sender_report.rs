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

// Rust port of pkg/sfu/forwarder.go:800-887 at LiveKit v1.14.1 (8a74bad9). Changed: translated to
// Rust; differences D-7.

//! The publisher's sender reports, one per spatial layer.

use super::{Forwarder, Kind, RefInfo, SenderReport, VideoLayerMode};
use crate::buffer::{DEFAULT_MAX_LAYER_SPATIAL, INVALID_LAYER_SPATIAL};

impl Forwarder {
    // forwarder.go:800-819
    /// Returns the layer whose reports count, and the current spatial layer.
    fn get_ref_layer(&self) -> (i32, i32) {
        if self.last_ssrc == 0 {
            return (INVALID_LAYER_SPATIAL, INVALID_LAYER_SPATIAL);
        }

        if self.kind == Kind::Audio {
            return (0, 0);
        }

        let current_layer_spatial = self.vls.get_current().spatial;
        if !(0..=DEFAULT_MAX_LAYER_SPATIAL).contains(&current_layer_spatial) {
            return (INVALID_LAYER_SPATIAL, INVALID_LAYER_SPATIAL);
        }

        if self.ref_video_layer_mode == VideoLayerMode::MultipleSpatialLayersPerStream {
            return (0, current_layer_spatial);
        }

        (current_layer_spatial, current_layer_spatial)
    }

    // forwarder.go:821-873
    /// A sender report of the publisher for one layer. A layer outside 0 to 2 and no report are
    /// ignored, as in Go.
    pub fn set_ref_sender_report(&mut self, layer: i32, sr_data: Option<SenderReport>) {
        // a stream restart can clear the publisher report between the report callback and this read
        let Some(sr_data) = sr_data else {
            return;
        };

        // Mark validity of time stamp offset.
        //
        // It is possible to implement mute using pause/unpause
        // which can be implemented using replaceTrack(null)/replaceTrack(track).
        // In those cases, the RTP time stamp may not jump across
        // the mute/pause valley (for the time it is replaced with null track).
        // So, relying on a report that happened before unmute/unpause
        // could result in incorrect RTCP sender report on subscriber side.
        //
        // It could happen like this
        //   1. Normal operation: publisher sending sender reports and
        //      subscribers use reports from publisher to calculate and send
        //      RTCP sender report.
        //   2. Publisher pauses: there are no more reports.
        //   3. When paused, subscriber can still use the publisher side sender
        //      report to send reports. Although the time since last publisher
        //      sender report is increasing, the reports would still be correct
        //      as they referencing a previous (albeit older) correct report.
        //   4. Publisher unpauses after 20 seconds. But, it may not have advanced
        //      RTP Timestamp by that much. Let us say, it advances only by 5 seconds.
        //   5. When subscriber starts forwarding packets, it will calculate
        //      a new time stamp offset to adjust to the new time stamp of publisher.
        //   6. But, when that same offset is used on an old publisher sender report
        //      (i. e. a report from before the pause), the subscriber side sender
        //      reports jumps ahead in time by 15 seconds.
        //
        // So, mark valid for reports after last switch.
        let (ref_layer, _) = self.get_ref_layer();
        let is_after_last_switch = sr_data.rtp_timestamp_ext >= self.last_switch_ext_incoming_ts;
        let ts_offset = self.rtp_munger.get_ts_offset();

        let Some(ref_info) = usize::try_from(layer)
            .ok()
            .and_then(|layer| self.ref_infos.get_mut(layer))
        else {
            return;
        };
        *ref_info = RefInfo {
            sender_report: Some(sr_data),
            ts_offset: 0,
            is_ts_offset_valid: false,
        };
        if layer == ref_layer && is_after_last_switch {
            ref_info.ts_offset = ts_offset;
            ref_info.is_ts_offset_valid = true;
        }
    }

    // forwarder.go:875-887
    /// What a sender report to the subscriber is made from: the current spatial layer, whether one
    /// stream carries every spatial layer, the offset to take from the publisher's timestamps, and
    /// the publisher's report. `(-1, false, 0, None)` when there is no usable report.
    #[must_use]
    pub fn get_sender_report_params(&self) -> (i32, bool, u64, Option<SenderReport>) {
        let (ref_layer, current_layer_spatial) = self.get_ref_layer();
        let ref_info = usize::try_from(ref_layer)
            .ok()
            .and_then(|layer| self.ref_infos.get(layer));
        match ref_info {
            Some(&RefInfo {
                sender_report: Some(sender_report),
                ts_offset,
                is_ts_offset_valid: true,
            }) => (
                current_layer_spatial,
                self.ref_video_layer_mode == VideoLayerMode::MultipleSpatialLayersPerStream,
                ts_offset,
                Some(sender_report),
            ),
            _ => (INVALID_LAYER_SPATIAL, false, 0, None),
        }
    }
}
