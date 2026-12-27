# Port ledger: LiveKit server v1.14.1 (`8a74bad9`), `pkg/sfu` to `crates/achilles-sfu`

Reason and target number: Refs: MR-16, MR-17

Oracle: The Go code, run from test files in a closed container, writes the case files under
`crates/achilles-sfu/tests/fixtures/`. The recorder is not in the repository yet.

Base commit: `8a74bad9688b94282ffb8f511a1f6645738886d1`.

Status is one of: todo, oracle ready, in progress, parity green, shadowed, cut over, old code deleted. Here
"parity green" means a test under `tests/` replays the case folder of the module, or replays it through the
folder of a module that uses it. "In progress" means the module is in `src/` and has no case folder. "Todo"
means it is not in `src/` yet.

Go paths are relative to `pkg/sfu/` unless they name `mediatransportutil`. New paths are relative to
`crates/achilles-sfu/src/`, case folders to `tests/fixtures/` and test files to `tests/`. The numbers in the
last column are those of [the list of differences](livekit-differences.md). A file header gives such a
difference by its number or in words. A difference in a signature only has no number and is written out.

| Module (old path) | New path | Depends on | Case file | Cases | Status | Differences |
|---|---|---|---|---|---|---|
| `buffer/videolayer.go` | `buffer/videolayer.rs` | none | through `videolayerselector/` (`parity_selector.rs`) | 0 | parity green | none |
| `receiver_base.go:87` (`type Bitrates`) | `bitrates.rs` | none | through `forwarderalloc/` and `trackermanager/` (`parity_forwarder.rs`, `parity_tracker.rs`) | 0 | parity green | none |
| `mediatransportutil` `pkg/codec/vp8.go`, `helpers.go`, `keyframe.go` | `codec/vp8.rs` | none | `vp8desc/` (`parity_vp8.rs`) | 81 | parity green | D-6; no `NilPacket`, as a slice is never nil |
| `buffer/buffer_base.go:81` (fields of `ExtPacket`), `:1324-1339`, `:1389-1408` | `packet.rs` | `codec` | through `vp8munger/`, `rtpmunger/` and `videolayerselector/` (`parity_vp8.rs`, `parity_rtp.rs`, `parity_selector.rs`) | 0 | parity green | none |
| `utils/rangemap.go` | `utils/rangemap.rs` | none | `rangemap/` (`parity_rtp.rs`) | 22 | parity green | One type parameter is both key and value |
| `rtpmunger.go` | `rtpmunger/mod.rs` | `packet`, `utils::rangemap` | `rtpmunger/` (`parity_rtp.rs`) | 48 | parity green | D-6, D-7, D-11 |
| `codecmunger/codecmunger.go`, `null.go`, `vp8.go` | `codecmunger/mod.rs`, `null.rs`, `vp8.rs` | `codec`, `packet` | `vp8munger/` (`parity_vp8.rs`) | 55 | parity green | `seed_state` takes only the VP8 state |
| `videolayerselector/temporallayerselector/temporallayerselector.go`, `vp8.go` | `videolayerselector/temporallayerselector/mod.rs`, `vp8.rs` | `packet` | `vp8temporal/` (`parity_vp8.rs`) | 31 | parity green | none |
| `videolayerselector/videolayerselector.go`, `base.go`, `simulcast.go`, `null.go` | `videolayerselector/mod.rs`, `base.rs`, `simulcast.rs`, `null.rs` | `buffer`, `packet`, `videolayerselector::temporallayerselector` | `videolayerselector/` (`parity_selector.rs`) | 57 | parity green | D-7, D-9 |
| `ccutils/probe_signal.go` | `ccutils/probe_signal.rs` | none | through `proberegulator/` (`parity_probe.rs`) | 0 | parity green | D-7 |
| `ccutils/trenddetector.go` | `ccutils/trenddetector.rs` | `packet` | `trenddetector/` (`parity_bwe.rs`) | 34 | parity green | D-7 |
| `ccutils/probe_regulator.go` | `ccutils/probe_regulator.rs` | `ccutils::go_convert`, `ccutils::probe_signal`, `packet` | `proberegulator/` (`parity_probe.rs`) | 14 | parity green | D-7 |
| `ccutils/prober.go` | `ccutils/prober.rs`, `prober_cluster.rs` | `ccutils::go_convert`, `packet` | `prober/` (`parity_probe.rs`) | 42 | parity green | D-7, D-15 |
| `pacer/probe_observer.go` | `pacer/probe_observer.rs` | `ccutils::prober`, `packet` | `probeobserver/` (`parity_probe.rs`) | 11 | parity green | D-7 |
| `bwe/bwe.go` | `bwe/mod.rs` | none | through `remotebwe/` (`parity_bwe.rs`) | 0 | parity green | D-7 |
| `bwe/remotebwe/nack_tracker.go` | `bwe/remotebwe/nack_tracker.rs` | `packet` | `nacktracker/` (`parity_bwe.rs`) | 15 | parity green | D-7 |
| `bwe/remotebwe/channel_observer.go` | `bwe/remotebwe/channel_observer.rs` | `bwe::remotebwe::nack_tracker`, `ccutils::trenddetector`, `packet` | `channelobserver/` (`parity_bwe.rs`) | 11 | parity green | D-7 |
| `bwe/remotebwe/probe_controller.go` | `bwe/remotebwe/probe_controller.rs` | `bwe`, `ccutils`, `packet` | `probecontroller/` (`parity_bwe.rs`) | 12 | parity green | D-7 |
| `bwe/remotebwe/remote_bwe.go` | `bwe/remotebwe/mod.rs` | `bwe`, `ccutils`, `packet` | `remotebwe/` (`parity_bwe.rs`) | 68 | parity green | D-7 |
| `streamtracker/interfaces.go`, `streamtracker.go`, `streamtracker_packet.go` | `streamtracker/mod.rs`, `streamtracker.rs`, `packet.rs` | `buffer`, `ccutils::go_convert`, `packet` | `streamtracker/` (`parity_tracker.rs`) | 16 | parity green | D-4, D-5, D-7 |
| `streamtrackermanager.go` | `streamtrackermanager.rs` | `bitrates`, `buffer`, `packet`, `streamtracker` | `trackermanager/` (`parity_tracker.rs`) | 8 | parity green | D-5, D-6, D-7, D-16, D-17, D-18 |
| `downtrack.go:67-68`, `:969-1032`, `:1612-1615`; `receiver_base.go:54-66`, `:756-769`; `buffer/buffer_base.go:276`, `:508-509`, `:709-747`; `rtpstats/rtpstats_base_lite.go:252-261` | `keyframe_request.rs` | `buffer`, `packet` | `keyframelimit/` (`parity_tracker.rs`) | 11 | parity green | D-7 |
| `forwarder.go:45-60`, `:73-193`, `:231-244`, `:248-509`, `:603-798`, `:889-905`, `:907-1121`, `:1123-1507`, `:1509-1774`, `:1776-1828`, `:2524-2641` | `forwarder/mod.rs`, `types.rs`, `allocate.rs`, `provisional.rs`, `distance.rs` | `bitrates`, `buffer`, `packet`, `videolayerselector` | `forwarderalloc/` (`parity_forwarder.rs`) | 27 | parity green | D-6, D-7, D-8, D-9 |
| `streamallocator/streamallocator.go:40-68`, `:83-99`, `:136-149`, `:181-301`, `:321-470`, `:503-577`, `:600-929`, `:931-1318`, `:1320-1382`, `:1384-1472`; `streamallocator/streamstateupdate.go`; `streamallocator/track.go` | `streamallocator/` | `bitrates`, `buffer`, `bwe`, `ccutils`, `forwarder`, `packet`, `streamtrackermanager` | `streamallocator/` (`parity_allocator.rs`) | 35 | parity green | D-2, D-6, D-7, D-12, D-14 |
| `forwarder.go:55-58`, `:67-70`, `:800-887`, `:1838-2513` | `forwarder/translate.rs`, `source_switch.rs`, `padding.rs`, `sender_report.rs` | `buffer`, `codecmunger`, `packet`, `rtpmunger`, `send_clock`, `utils`, `videolayerselector` | `forwarder/` (`parity_packets.rs`) | 16 | parity green | D-6, D-7, D-8, D-9, D-10, D-11 |
| `rtpstats/rtpstats_sender.go:367`, `:496-643`, `:839-863`; `rtpstats/rtpstats_base.go:33-34`, `:283-293`, `:450-492`; `utils/rtputil/rtpconverter.go` of `protocol` | `send_clock.rs` | `forwarder`, `packet` | through `forwarder/` (`parity_packets.rs`) | 0 | parity green | D-7, D-8, D-19 |
| `pkg/utils/wraparound.go` and `helpers.go:26-44` of `mediatransportutil` | `utils/wraparound.rs`, `ntp_time.rs` | none | none | 0 | in progress | none |

Cases are the lines of the `.jsonl` files in the folder, one case per line, without the header line that opens
each file: 614 cases in 20 folders.

## Our own code, not a port

| Path | What it is for | Unit test file |
|---|---|---|
| `ours/padding_filter.rs` | Takes the padding-only packets of one incoming stream out of its sequence numbers | `ours/padding_filter_tests.rs` |
| `ours/received_window.rs` | Finds second copies and too old packets of one incoming stream, before anything else counts them | `ours/received_window_tests.rs` |
| `ours/temporal_dropper.rs` | Calls three ported pieces for one outgoing VP8 stream, until the forwarder is ported in full | `ours/temporal_dropper_tests.rs`, `ours/temporal_dropper_source_tests.rs`, `ours/temporal_dropper_copy_tests.rs` |
| `ours/wallclock.rs` | The server time at which a received packet was captured, one mapping for all streams of a publisher | `ours/wallclock_tests.rs` |
| `ours/video_budget.rs` | Takes a reserve for each sound track off the estimate before the allocator sees it | in the same file |
| `ccutils/go_convert.rs` | Number conversions that Go and Rust do differently | in the same file |
| `codecmunger/ordered_map.rs` | A map that keeps entries in the order their key was first set | in the same file |
| `streamallocator/engine.rs` | What the allocator asks of the engine that owns the forwarders and the send path | none of its own; `streamallocator/test_support.rs` is the engine of the tests |

## Not ported, on purpose

| Go path | Reason, as the code states it |
|---|---|
| `videolayerselector/ddforwarder.go`, `dependencydescriptor.go`, `decodetarget.go`, `framechain.go`, `framenumberwrapper.go`, `selectordecisioncache.go`, `vp9.go` | SVC and the dependency descriptor |
| `videolayerselector/temporallayerselector/dependencydescriptor.go` | Left out, no reason of its own |
| `videolayerselector/temporallayerselector/null.go` | For codecs without temporal filtering |
| `codecmunger/ddtemporal.go` | The dependency descriptor |
| `mediatransportutil` `pkg/codec`: `ExtractVP8VideoSize`, other codecs | Left out, no reason given |
| `bwe/`: the estimator that reads transport feedback, `bwe.NullBWE` | Only the estimator that reads REMB is ported |
| `pacer/`: the pacers | Only what counts the packets of a probe is ported |
| `streamtracker/streamtracker_frame.go` | The frame tracker is not the default tracker type |
| `streamtracker/streamtracker_dd.go`, `StreamTrackerWorker` | The dependency descriptor is not negotiated |
| `streamtrackermanager.go`: frame tracker and dependency descriptor parts | Only the packet tracker is here |
| `rtpmunger.go`: `FilterRTX` | The transport library answers resend requests |
| `rtpmunger.go`: `GetState`, `DebugInfo` | Moving a session to another node only; `debug_state` has the same fields |
| `streamallocator/streamallocator.go:307-312`, `:472-486`, `:716-723`: transport feedback | The engine gets REMB |
| `streamallocator/streamallocator.go:579-597`: `IsBWEEnabled`, `BWEType` | The engine decides which header extensions to write |
| `streamallocator/streamallocator.go:1339-1354`: probe mode `media` | LiveKit's default is `padding` |
| `streamallocator/streamallocator.go:1436-1441`: the mutex and the copy of the track list | They exist for Go's threads |
| `streamallocator/track.go:104-106`: `Track.Priority` | Nothing calls it. `debug_state` has the priority of each track |
| `streamallocator/track.go:133-135`: `WritePaddingRTP` | Nothing calls it |
| `streamallocator/streamallocator.go:321-324`, `downtrack.go:970-972`: the check that the track is video | `add_track` and the key frame throttle are given no kind of track. The caller uses them for video tracks only |
| `downtrack.go:2147-2160`: a subscriber's own PLI | The caller asks the throttle itself |
| `buffer/buffer_base.go:1824-1895`: `seedKeyFrame` | Left out, no reason given |
| `rtpstats/rtpstats_sender.go`: the counts and the snapshots | The send clock is only asked for the expected RTP time. What reads the rest, the sender report built there, connection quality, playout delay and the exported statistics, is not in the crate |
| `utils/rtputil/rtpconverter.go` of `protocol`: the 32-bit forms `ToDuration` and `ToRTP` | Nothing in `pkg/sfu` calls them. `send_clock.rs` works with extended timestamps |
| Key frame request statistics | A closed buffer is one the caller no longer has |
| Log lines, `String` and `MarshalLogObject` methods | Only log lines use them |
