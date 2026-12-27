# Case files recorded from LiveKit's Go code

Each file holds inputs, outputs and inner states recorded from LiveKit server v1.14.1, commit
`8a74bad9688b94282ffb8f511a1f6645738886d1`, and from the `mediatransportutil` module it pins
(`v0.0.0-20261116220501-6af81419a977`). A program wrote them. Nobody typed a case, and nobody edits one.

## Files

JSON Lines, one file per part and profile: `<part>/<profile>.jsonl`. Parts: `vp8desc`, `vp8temporal`, `vp8munger`,
`rangemap`, `rtpmunger`, `trenddetector`, `nacktracker`, `channelobserver`, `remotebwe`, `videolayerselector`, `proberegulator`,
`probecontroller`, `probeobserver`, `prober`, `streamtracker`, `trackermanager`, `keyframelimit`, `forwarderalloc`,
`streamallocator`, `forwarder`.

Line 1 is the header:

```json
{"format":1,"part":"vp8munger","profile":"reorder","livekit":"8a74bad9688b94282ffb8f511a1f6645738886d1","go":"1.26.9","oracle":"<commit of the oracle>","seed":"0000000000000001","cases":2}
```

`seed` is 16 hex digits, or `null` when no generator made the inputs, as in `remotebwe/recorded.jsonl`. `cases` is the number of lines after the header.
Every other line is one case, a whole scenario on one object:

```json
{"id":"<part>/<profile>/000012","init":{},"steps":[["name",<inputs>,"=>",<outputs>]],"state":[[16,{}],[32,{}]],"final":{}}
```

- `init` says how the object is built, see each part.
- A step is an array: the step name, the inputs in order, the string `"=>"`, the outputs in order.
- `state` is the dump of every field of the Go struct after step 16, 32, 48 and so on. Steps count from 1. `final` is the
  dump after the last step, always present. A part without inner state has `"state":[]` and `"final":{}`.

Values:

- Integers are exact. Unsigned 64-bit fields use the whole range up to 18446744073709551615, so read them as `u64`, never as a float.
- A floating point number is a string, the text Go prints with `strconv.FormatFloat(f, 'g', -1, 64)`: the shortest decimal that gives
  the same `f64` again, so parse it and compare the bits. It has an exponent below 1e-4 and from 1e6 on (`"1e-05"`, `"1.5e+06"`).
  Not a number and the infinities are `"NaN"`, `"+Inf"` and `"-Inf"`. No `f64` stands in a file as a JSON number.
- Times and durations are whole nanoseconds. A time counts from the time 0 of the case. Go's zero time, a time never set, is `null`.
- Bytes are lowercase hex in a string. No bytes is `""`. An absent value is `null`.
- Keys in a dump are the Go field names in snake case.
- An ordered map of Go is an array of `[key, value]` pairs in its order, oldest first.
- A function that can fail has as first output the name of the error, or `null` when it worked. After an error name only the
  outputs this file lists for that error follow.
- `"invalid"` as the error means the Go code panicked on this input. Only `forwarderalloc/invalid.jsonl` has it. The port
  returns its error `Invalid` there and changes nothing.

## Rules the recorder keeps

- The same seed gives the same bytes. Case number n of a profile and a seed is the same whatever the count is.
- The recorded files `vp8.go`, `codecmunger.go`, `null.go` (`pkg/sfu/codecmunger/`), `rtpmunger.go`, `utils/rangemap.go`,
  `temporallayerselector/vp8.go` and, in the module, `codec/vp8.go`, `codec/helpers.go` and `IsVP8KeyFrame` of `codec/keyframe.go`
  were searched for `time.`, `rand.`, `go func`, `sync.` and `chan`: no match. They start no goroutine, read no clock and draw no random number.
  The same holds for `videolayerselector.go`, `base.go`, `simulcast.go`, `null.go` (`pkg/sfu/videolayerselector/`) and `temporallayerselector/null.go`.
- `ccutils/trenddetector.go` and `bwe/remotebwe/{remote_bwe,channel_observer,nack_tracker}.go` start no goroutine and draw no random number. They
  read the clock, see the next section. The same holds for `ccutils/probe_regulator.go`, `bwe/remotebwe/probe_controller.go` and `pacer/probe_observer.go`.
- `ccutils/prober.go` starts one goroutine, which wakes up by a ticker. See part `prober`.
- `streamtracker/streamtracker.go` starts a goroutine with two tickers for each layer that sends, `streamtrackermanager.go` one with one ticker, and
  `keyFrameRequester` in `downtrack.go` is a goroutine with a timer. See their parts. None of them draws a random number.
- `forwarder.go`, the methods that part `forwarderalloc` calls: no goroutine and no random number. They read the clock in one place, for the option
  in its profile `grace`.
- The rest of `forwarder.go`, which part `forwarder` calls: no goroutine. It reads the clock at a change of source and for the start and the blank frames, and draws two random
  numbers in `maybeStart`. `rtpstats_sender.go` reads the clock and draws none.
- `streamallocator.go` keeps its tracks in a Go map, sorts them with an unstable sort, and starts goroutines for its pings and its prober. The recorder
  gives them one order, see part `streamallocator`.
- The others iterate over no Go map. The ordered map (`github.com/elliotchance/orderedmap/v3`) keeps a linked list, and the dump walks that list.

## Time

The parts `trenddetector`, `nacktracker`, `channelobserver`, `remotebwe`, `proberegulator`, `probecontroller` and `probeobserver` depend on the time
between two calls, and so do `prober`, `streamtracker`, `trackermanager`, `keyframelimit`,
`forwarderalloc` and `forwarder`, which have a step `advance_to` for time. `streamallocator` has it too. `init.now` is the time
at which the object is made. In the first seven the first input of every step is the time of that call. It never goes back. The code sees exactly that time, so a
limit can be met to the nanosecond.

Go reads the clock itself, with `time.Now`, `time.Since`, `mono.Now` and `mono.UnixNano`. The recorder runs each case in a bubble of Go's own package
`testing/synctest`, where the clock stands still and moves only while every goroutine sleeps, by the length of that sleep and in no real time.
Before each step the recorder sleeps until the time of the step and then checks that `time.Since` and `mono.Now` both show it.
**No line of LiveKit's source is changed for this**: the recorder only adds test files. The one part that runs on an edited copy is `streamallocator`, and
its section lists every edit.

A case may start at 0 or at any later time. Nothing in a dump but the times themselves may depend on it.

## Settings

Those of production:

- Range map: size 100, keys and values `uint64` (`rtpmunger.go:76`).
- RTP munger: `NewRTPMunger(logger)` (`forwarder.go:314`). It has no other setting.
- VP8 munger: `NewVP8FromOther(NewNull())`, as `forwarder.go:316` and `:432` build it, and `NewVP8FromOther(<the VP8 munger in use>)` when the codec is determined again.
- Temporal selector: `NewVP8(logger)` (`forwarder.go:433`). It has no setting.
- A packet reaches the munger and the selector as the receive buffer hands it over without a dependency descriptor
  (`buffer/buffer_base.go:1390` to 1420): `ExtPacket.VP8` is the result of `Unmarshal`, `ExtPacket.Temporal` is its `TID`,
  `ExtPacket.IsKeyFrame` is its `IsKeyFrame`.

- Estimate from REMB: `DefaultRemoteBWEConfig` with nothing changed, which is what the server takes without a setting of its own
  (`config.go:676`, `transport.go:664`). The parts below it take their two default configs, with and without a probe.
- Probing: `DefaultProbeControllerConfig` and in it `DefaultProbeRegulatorConfig`. The profile `configs` of `proberegulator` has others.
- Video layer selector: `NewNull(logger)`, `SetMaxTemporal(3)`, `SetEnableStartAtDesiredQuality(…)`, `NewSimulcastFromOther(…)`,
  `SetTemporalLayerSelector(NewVP8(logger))`, in this order (`forwarder.go:315` to 322, 427, 433).

- Stream tracker: `DefaultStreamTrackerManagerConfig`, the packet tracker. A camera checks its status every 500 ms and measures the bitrate every
  second. Its lowest layer needs 1 packet in a check and 4 checks in a row to count as active again, the layers above it 5 and 20. A shared screen
  checks every 2 s, needs 1 packet once, and measures every 4 s.
- Key frame limit: `DefaultPLIThrottleConfig`.
- Forwarder: the flags of `NewDownTrack` (`downtrack.go:440`): `skipReferenceTS` and `disableOpportunisticAllocation` are `false`. LiveKit's own tests
  set both to `true`. `enableStartAtDesiredQuality` is an option of the server that nothing in it switches on, so it is `false` except in the profile `grace`.

The examples below are recorded cases. Those of `vp8desc` are complete, the others show the first steps only,
with the dump at the end of the whole case.

## Part `vp8desc`

Go: `mediatransportutil/pkg/codec/vp8.go`, `helpers.go:23`, `keyframe.go:148`. No state. `init` is `{}`.

A descriptor is an array of 14 values in the order of the Go struct:
`[first_byte, s, i, m, picture_id, l, tl0picidx, t, tid, y, k, keyidx, header_size, is_key_frame]`.

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `unmarshal` | `VP8.Unmarshal(payload)` on an empty `VP8` | payload in hex | error, descriptor. After an error nothing follows: Go leaves a half filled struct, and the buffer drops the packet |
| `marshal_to` | `VP8.MarshalTo(buf)` with 8 zero bytes | descriptor | error, the `n` bytes written. After an error nothing follows |
| `picture_id_size_diff` | `VPxPictureIdSizeDiff(mBit1, mBit2)` | two booleans | -1, 0 or 1 |
| `is_key_frame` | `IsVP8KeyFrame(payload)` | payload in hex | boolean, `false` also for a broken descriptor |

Errors: `nil_packet`, `short_packet`, `invalid_packet`. A `null` payload is Go's nil slice and gives `nil_packet`. No generated case
has it: the receive buffer returns before the descriptor when the payload is empty (`buffer_base.go:1335`), and a Rust slice has no nil.
`""` gives `short_packet`.

The key frame check of the receive buffer is `ep.IsKeyFrame = vp8Packet.IsKeyFrame` (`buffer_base.go:1395`), the last value of the descriptor.
`IsVP8KeyFrame` gives the same answer from the bytes.

```json
{"id":"vp8desc/cut/000000","init":{},"steps":[["unmarshal","","=>","short_packet"],["unmarshal","80","=>","short_packet"],["unmarshal","80f0","=>","short_packet"],["unmarshal","80f0c1","=>","short_packet"],["unmarshal","80f0c1a9","=>","short_packet"],["unmarshal","80f0c1a94e","=>","short_packet"],["unmarshal","80f0c1a94e89","=>","short_packet"],["unmarshal","80f0c1a94e894c","=>",null,[128,false,true,true,16809,true,78,true,2,false,true,9,6,false]],["is_key_frame","80f0c1a94e89","=>",false]],"state":[],"final":{}}
```

## Part `vp8temporal`

Go: `pkg/sfu/videolayerselector/temporallayerselector/vp8.go`. The selector keeps nothing between calls. `init` is `{}`.

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `select` | `VP8.Select(extPkt, current, target)` | `current`, `target`, `extPkt.Temporal`, `extPkt.VP8` as `[is_key_frame, s, y]` or `null`, `extPkt.Packet.Marker` | `this`, `next` |

The profile `complete` holds every combination of `current` and `target` from -1 to 3, `Temporal` from 0 to 3 and the booleans, one
case per pair of `current` and `target`. In `layer_sync` the steps of a case follow each other: `current` is the `next` of the step before.

```json
{"id":"vp8temporal/layer_sync/000000","init":{},"steps":[["select",0,-1,0,[false,true,false],false,"=>",0,0],["select",0,-1,0,[false,false,false],true,"=>",0,-1],["select",-1,-1,2,[false,true,false],false,"=>",-1,-1],["select",-1,-1,2,[false,false,false],true,"=>",-1,-1],["select",-1,-1,1,[false,true,false],false,"=>",-1,-1],["select",-1,-1,1,[false,false,false],true,"=>",-1,-1]],"state":[],"final":{}}
```

## Part `vp8munger`

Go: `pkg/sfu/codecmunger/vp8.go`, `codecmunger.go`, `null.go`.

`init` is one of:

- `{"munger":"vp8","seed":null}`: `NewVP8FromOther(NewNull(logger), logger)`.
- `{"munger":"vp8","seed":{…}}`: the same, after `SeedState` on the `Null` munger with this `VP8MungerState`. Keys: `ext_last_picture_id`,
  `picture_id_used`, `last_tl0_pic_idx`, `tl0_pic_idx_used`, `tid_used`, `last_key_idx`, `key_idx_used`. Only in the profile `seeded`.
- `{"munger":"null"}`: `NewNull(logger)`, what sound uses. Only in the profile `null`. Its dumps are `{}`.

A packet is its RTP payload in hex, the descriptor and one byte of the picture. Parse it with the descriptor part. `null` is a packet
without a VP8 descriptor (`extPkt.VP8 == nil`, `Temporal` 0).

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `set_last` | `SetLast(extPkt)` | packet | none |
| `offsets` | `UpdateOffsets(extPkt)` | packet | none |
| `get` | `UpdateAndGet(extPkt, snOutOfOrder, snHasGap, maxTemporalLayer)` | packet, `snOutOfOrder`, `snHasGap`, `maxTemporalLayer` | error, incoming header size, the `n` bytes of the new header. After an error nothing follows |
| `pad` | `UpdateAndGetPadding(newPicture)` | `newPicture` | error, bytes. The null munger gives `null, null` |
| `from_other` | `NewVP8FromOther(<this munger>)`, the steps after it use the new object | none | none |
| `cycle` | `UpdateAndGet(packet, false, false, 3)` for each packet of the list, the whole list `count` times | `count`, list of packets | none, the results are not recorded |

`cycle` exists to bring the extended picture number near the `int32` maximum. It is about 200,000 calls.

Errors: `not_vp8`, `out_of_order_vp8_picture_id_cache_miss`, `filtered_temporal_layer`, `short_packet`.
`ErrFilteredOutOfOrder` (`filtered_out_of_order`) is never returned by these files.

Dump: `picture_id_wrap_handler` with `max_picture_id`, `max_m_bit`, `total_wrap`, `last_wrap`; then `ext_last_picture_id`,
`picture_id_offset`, `picture_id_used`, `last_tl0_pic_idx`, `tl0_pic_idx_offset`, `tl0_pic_idx_used`, `tid_used`, `last_key_idx`,
`key_idx_offset`, `key_idx_used`, and the ordered maps `missing_picture_ids`, `dropped_picture_ids`, `exempted_picture_ids`.

```json
{"id":"vp8munger/steady/000000","init":{"munger":"vp8","seed":null},"steps":[["set_last","90f08171ef1400","=>"],["get","90f08171ef1400",false,false,3,"=>",null,6,"90f08171ef14"],["get","80f08171ef1403",false,false,3,"=>",null,6,"80f08171ef14"],["get","b0f08172ef9401",false,false,3,"=>",null,6,"b0f08172ef94"],["get","90f08173ef5401",false,false,3,"=>",null,6,"90f08173ef54"]],"state":[],"final":{"picture_id_wrap_handler":{"max_picture_id":399,"max_m_bit":true,"total_wrap":0,"last_wrap":0},"ext_last_picture_id":399,"picture_id_offset":0,"picture_id_used":true,"last_tl0_pic_idx":246,"tl0_pic_idx_offset":0,"tl0_pic_idx_used":true,"tid_used":true,"last_key_idx":20,"key_idx_offset":0,"key_idx_used":true,"missing_picture_ids":[],"dropped_picture_ids":[],"exempted_picture_ids":[]}}
```

## Part `rangemap`

Go: `pkg/sfu/utils/rangemap.go`. `init` is `{"size":100}`: `NewRangeMap[uint64, uint64](size)`.

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `clear` | `ClearAndResetValue(start, val)` | `start`, `val` | none |
| `dec` | `DecValue(end, dec)` | `end`, `dec` | none |
| `exclude` | `ExcludeRange(startInclusive, endExclusive)` | both | error |
| `get` | `GetValue(key)` | `key` | error, value. After an error nothing follows, Go returns 0 |

Errors: `reversed_order`, `key_not_found`, `key_too_old`, `key_excluded`.

Dump: `half_range`, `size`, `ranges` as an array of `[start, end, value]`. The last range is the open one, its `end` is 0.

```json
{"id":"rangemap/start/000003","init":{"size":100},"steps":[["clear",65536,0,"=>"],["get",65535,"=>","key_too_old"],["get",65536,"=>",null,0],["dec",65536,9,"=>"],["get",65536,"=>",null,0],["exclude",65538,65544,"=>",null],["exclude",65546,65547,"=>",null],["get",65517,"=>","key_too_old"]],"state":[],"final":{"half_range":9223372036854775808,"size":100,"ranges":[[65536,65536,0],[65537,65537,18446744073709551607],[65544,65545,18446744073709551613],[65548,65550,18446744073709551615],[65551,65554,18446744073709551608],[65556,65557,18446744073709551609],[65558,65560,18446744073709551607],[65562,65563,18446744073709551608],[65564,65566,18446744073709551599],[65568,65570,18446744073709551600],[65573,65573,18446744073709551602],[65574,0,18446744073709551596]]}}
```

## Part `rtpmunger`

Go: `pkg/sfu/rtpmunger.go` without `FilterRTX`. `init` is `{}`.

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `set_last` | `SetLastSnTs(extPkt)` | `ExtSequenceNumber`, `ExtTimestamp` | none |
| `offsets` | `UpdateSnTsOffsets(extPkt, snAdjust, tsAdjust)` | `ExtSequenceNumber`, `ExtTimestamp`, `snAdjust`, `tsAdjust` | none |
| `dropped` | `PacketDropped(extPkt)` | `ExtSequenceNumber` | none |
| `get` | `UpdateAndGetSnTs(extPkt, marker)` | `ExtSequenceNumber`, `ExtTimestamp`, length of the payload, `extPkt.IsKeyFrame`, `marker` | error, `snOrdering`, `extSequenceNumber`, `extTimestamp`. After an error only `snOrdering` follows |
| `pad` | `UpdateAndGetPaddingSnTs(num, clockRate, frameRate, forceMarker, extRtpTimestamp)` | the five values | error, array of `[extSequenceNumber, extTimestamp]`. After an error nothing follows. `num` 0 gives `null, []` |
| `boundary` | `IsOnFrameBoundary()` | none | boolean |
| `seed_state` | `SeedState(state)` | the six values of `RTPMungerState`: last and second last sequence number, last and second last timestamp, last and second last marker | none |

`snOrdering` is `contiguous`, `out_of_order`, `gap` or `duplicate`. Go returns it with an error too, but the forwarder does not read it then
(`forwarder.go:2209`), so a port that returns a `Result` may leave it out of the comparison.

`seed_state` is only in the profile `seeded`. `GetState`, `GetExtLastTimestamp`, `GetTSOffset` and `DebugInfo` return fields the dump already has.

Errors: `out_of_order_sequence_number_cache_miss`, `padding_only_packet`, `duplicate_packet`, `padding_not_on_frame_boundary`.

Dump: `ext_highest_incoming_sn`, `sn_range_map` (as in part `rangemap`), `ext_last_sn`, `ext_second_last_sn`, `sn_offset`, `ext_last_ts`,
`ext_second_last_ts`, `ts_offset`, `last_marker`, `second_last_marker`, `ext_rtx_gate_sn`, `is_in_rtx_gate_region`, and `counters`. `counters` is not a Go
field. It counts the log lines at level warning and error since the object was made:

| Counter | Go message | Line of `rtpmunger.go` |
|---|---|---|
| `last_sn_mismatch` | last outgoing sequence number mismatch | 153 |
| `cannot_roll_back` | cannot roll back on drop | 157 |
| `exclude_range` | could not exclude range | 161, 248 |
| `unexpected_ordering` | unexpected packet ordering | 223 |
| `sn_offset` | could not get sequence number offset | 353 |

```json
{"id":"rtpmunger/start/000000","init":{},"steps":[["set_last",0,130335193,"=>"],["get",0,130335193,329,true,true,"=>",null,"contiguous",0,130335193],["get",18446744073709551615,130332193,50,false,true,"=>","out_of_order_sequence_number_cache_miss","out_of_order"],["get",1,130336153,707,false,true,"=>",null,"contiguous",1,130336153],["get",2,130337113,350,false,true,"=>",null,"contiguous",2,130337113],["get",3,130338073,175,false,false,"=>",null,"contiguous",3,130338073],["dropped",3,"=>"],["get",4,130338073,954,false,true,"=>",null,"contiguous",3,130338073]],"state":[],"final":{"ext_highest_incoming_sn":12,"sn_range_map":{"half_range":9223372036854775808,"size":100,"ranges":[[0,2,0],[5,6,2],[7,0,18446744073709551615]]},"ext_last_sn":13,"ext_second_last_sn":10,"sn_offset":18446744073709551615,"ext_last_ts":130341913,"ext_second_last_ts":130340953,"ts_offset":0,"last_marker":true,"second_last_marker":false,"ext_rtx_gate_sn":0,"is_in_rtx_gate_region":true,"counters":{"last_sn_mismatch":0,"cannot_roll_back":0,"exclude_range":0,"unexpected_ordering":1,"sn_offset":0}}}
```

## Part `trenddetector`

Go: `pkg/sfu/ccutils/trenddetector.go`, as `TrendDetector[int64]`. `init` is `{"now":…,"config":{…}}`: `NewTrendDetector(params)` at that time.
Config: `required_samples`, `required_samples_min`, `downward_trend_threshold` (float), `downward_trend_max_wait`, `collapse_threshold`, `validity_window`.
Most cases have one of the two configs of `bwe/remotebwe/channel_observer.go:81` to 107. The profile `configs` has others.

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `add_value` | `AddValue(value)` | now, value | none |
| `seed` | `Seed(value)` | now, value | none |
| `get_lowest`, `get_highest` | `GetLowest()`, `GetHighest()` | now | value |
| `get_direction` | `GetDirection()` | now | `inconclusive`, `upward` or `downward` |
| `has_enough_samples` | `HasEnoughSamples()` | now | boolean |
| `kendalls_tau` | `kendallsTau()` | now | float |

`seed` is only in the profile `seed`. Nothing in LiveKit calls `Seed` at this commit.

Dump: `start_time`, `num_samples`, `samples` as an array of `[value, at]`, oldest first, `lowest_value`, `highest_value`, `direction`.

```json
{"id":"trenddetector/steady/000000","init":{"now":1000000000,"config":{"required_samples":12,"required_samples_min":8,"downward_trend_threshold":"-0.6","downward_trend_max_wait":5000000000,"collapse_threshold":500000000,"validity_window":10000000000}},"steps":[["get_direction",1000000000,"=>","inconclusive"],["kendalls_tau",1000000000,"=>","0"],["add_value",1000000000,2457731,"=>"],["get_direction",1000000000,"=>","inconclusive"],["add_value",1209659657,2457731,"=>"],["get_direction",1209659657,"=>","inconclusive"],["add_value",2213077444,2457731,"=>"]],"state":[],"final":{"start_time":1000000000,"num_samples":14,"samples":[[2457731,11532711483]],"lowest_value":2457731,"highest_value":2457731,"direction":"inconclusive"}}
```

## Part `nacktracker`

Go: `pkg/sfu/bwe/remotebwe/nack_tracker.go`. `init` is `{"now":…,"config":{…}}` with `window_min_duration`, `window_max_duration`, `ratio_threshold` (float).

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `add` | `Add(packets, repeatedNacks)` | now, both as `u32` | none |
| `get_ratio` | `GetRatio()` | now | float |
| `is_triggered` | `IsTriggered()` | now | boolean |

Dump: `window_start_time` (`null` without a window), `packets`, `repeated_nacks`. The two counters wrap at 32 bits in Go.

```json
{"id":"nacktracker/window_limit/000000","init":{"now":1,"config":{"window_min_duration":2000000000,"window_max_duration":3000000000,"ratio_threshold":"0.08"}},"steps":[["add",1,100,0,"=>"],["get_ratio",1,"=>","0"],["is_triggered",1,"=>",false],["add",92504208,24,7,"=>"],["get_ratio",92504208,"=>","0.2916666666666667"],["is_triggered",92504208,"=>",false],["is_triggered",2092504207,"=>",false],["is_triggered",2092504208,"=>",false]],"state":[],"final":{"window_start_time":null,"packets":0,"repeated_nacks":0}}
```

## Part `channelobserver`

Go: `pkg/sfu/bwe/remotebwe/channel_observer.go`. `init` is `{"now":…,"config":{"estimate":{…},"nack":{…}}}` with the configs of the two parts above.

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `add_estimate` | `AddEstimate(estimate)` | now, estimate | none |
| `add_nack` | `AddNack(packets, repeatedNacks)` | now, both as `u32` | none |
| `seed_estimate` | `SeedEstimate(estimate)` | now, estimate. Only in the profile `seed`, LiveKit does not call it | none |
| `get_trend` | `GetTrend()` | now | `inconclusive`, `clearing` or `congesting`; the reason `none`, `estimate` or `loss` |
| `get_lowest_estimate`, `get_highest_estimate` | the methods of that name | now | value |
| `has_enough_estimate_samples` | `HasEnoughEstimateSamples()` | now | boolean |
| `get_nack_ratio` | `GetNackRatio()` | now | float |

Dump: `estimate_trend` as in part `trenddetector`, `nack_tracker` as in part `nacktracker`.

```json
{"id":"channelobserver/both/000000","init":{"now":0,"config":{"estimate":{"required_samples":12,"required_samples_min":8,"downward_trend_threshold":"-0.6","downward_trend_max_wait":5000000000,"collapse_threshold":500000000,"validity_window":10000000000},"nack":{"window_min_duration":2000000000,"window_max_duration":3000000000,"ratio_threshold":"0.08"}}},"steps":[["add_estimate",0,383543,"=>"],["add_nack",0,35,8,"=>"],["get_trend",0,"=>","inconclusive","none"],["get_nack_ratio",0,"=>","0.22857142857142856"],["add_estimate",279964960,414949,"=>"],["add_nack",279964960,59,8,"=>"]],"state":[],"final":{"estimate_trend":{"start_time":0,"num_samples":30,"samples":[[606067,7240156628],[590917,7469931450],[533687,8062912737],[504905,8320936740],[445937,8570789928],[419237,8917018833],[393259,9137816790],[384220,9402530534],[358492,9819456710],[330926,10345374946],[311786,10617432937],[274466,11105304774]],"lowest_value":274466,"highest_value":813743,"direction":"downward"},"nack_tracker":{"window_start_time":9819456710,"packets":125,"repeated_nacks":36}}}
```

## Part `remotebwe`

Go: `pkg/sfu/bwe/remotebwe/remote_bwe.go` and `bwe/bwe.go`. `init` is `{"now":…}`: `NewRemoteBWE` with the default config, then `SetBWEListener`.

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `handle_remb` | `HandleREMB(receivedEstimate, expectedBandwidthUsage, sentPackets, repeatedNacks)` | now, the four values | calls |
| `update_rtt` | `UpdateRTT(rtt)` | now, seconds as a float | calls, always none |
| `reset` | `Reset()` | now | calls, always none, also when the state was `congested` |
| `congestion_state` | `CongestionState()` | now | state |

`calls` is the array of the calls of `OnCongestionStateChange` this step caused, each `[from, to, estimatedAvailableChannelCapacity]`. A state is `none`,
`early_warning` or `congested`. This code never gives `early_warning`. A call from `congested` to `congested` tells a new capacity.

Steps for probing, only in the profiles `probe_…` and `nack_burst_…`. A cluster is written as in the next section.

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `can_probe` | `CanProbe()` | now | boolean |
| `probe_duration` | `ProbeDuration()` | now | nanoseconds |
| `probe_cluster_starting` | `ProbeClusterStarting(pci)` | now, cluster | calls, always none |
| `probe_cluster_done` | `ProbeClusterDone(pci)` | now, cluster | calls, always none |
| `probe_cluster_is_goal_reached` | `ProbeClusterIsGoalReached()` | now | boolean |
| `probe_cluster_finalize` | `ProbeClusterFinalize()` | now | calls, always none; signal `inconclusive`, `congesting` or `not_congesting`; capacity; whether there is a result |

These profiles have `"probe":true` in `init`. It changes only the dump, which then has `probe_controller` too, as in part `probecontroller`.

In the profiles `nack_burst_…` the estimate stays the same while repeated NACKs begin, and end or go on. Their driver makes the calls of the stream
allocator at the times it makes them: a ping every 100 ms while the subscriber gets less than the wanted rate, probes, `reset` when it gets all of it again.
Pings with the same answers as the ping before are left out, so `can_probe` is there when its answer changes. A list of nine rates stands in for the layers
of a video. A cluster is complete when its time is over.

The profile `recorded` was recorded from a browser in a test room, not generated. A case is what one subscriber's browser sent, one estimate per
second. Time 0 is the first second of the subscriber, and an estimate comes some seconds later: the silence is only time that passes. The log gives the
estimate and the wanted rate in whole kbit/s, assumed to be 1000 bit/s each, and the cases have them in bit/s, the unit of `HandleREMB`. The wanted rate
there is that of all media the subscriber gets, sound included, while LiveKit's own caller counts only video in `expectedBandwidthUsage`
(`streamallocator.go:1279`). Packets and repeated NACKs were not in the log and are 0. The outputs are those of the Go code, as everywhere.

Dump: `last_received_estimate`, `last_expected_bandwidth_usage`, `committed_channel_capacity`, `congestion_state`, `congestion_state_switched_at`,
`rtt` (a float, the field of `probeController`), `channel_observer` as in part `channelobserver`, and `probe_controller` where `init` asks for it.

The capacity after losses is `int64(float64(usage) * (1.0 - 0.4*ratio))` and the threshold is `int64(0.95 * float64(usage))`, both cut towards zero.
The cases were recorded on amd64, where Go does each operation on its own. A port must not fuse the multiplication and the subtraction.

```json
{"id":"remotebwe/expected_usage/000000","init":{"now":433720851607715},"steps":[["handle_remb",433720851607715,2142228,2142228,50,0,"=>",[]],["handle_remb",433721051607715,2141228,2141228,50,0,"=>",[]],["handle_remb",433721251607715,2140228,2140228,50,0,"=>",[]],["handle_remb",433721451607715,2139228,2139228,50,0,"=>",[]]],"state":[],"final":{"last_received_estimate":2127228,"last_expected_bandwidth_usage":2239186,"committed_channel_capacity":2128228,"congestion_state":"congested","congestion_state_switched_at":433723651607715,"rtt":"0.07","channel_observer":{"estimate_trend":{"start_time":433720851607715,"num_samples":16,"samples":[[2138228,433721651607715],[2137228,433721851607715],[2136228,433722051607715],[2135228,433722251607715],[2134228,433722451607715],[2133228,433722651607715],[2132228,433722851607715],[2131228,433723051607715],[2130228,433723251607715],[2129228,433723451607715],[2128228,433723651607715],[2127228,433723851607715]],"lowest_value":2127228,"highest_value":2142228,"direction":"downward"},"nack_tracker":{"window_start_time":null,"packets":0,"repeated_nacks":0}}}}
```

## Part `videolayerselector`

Go: `videolayerselector.go`, `base.go`, `simulcast.go`, `null.go` of `pkg/sfu/videolayerselector/`. `init` is `{"selector":"null"}` for `NewNull(logger)` or
`{"selector":"simulcast"}` for `NewSimulcast(logger)`. A layer is `[spatial, temporal]`, -1 is an invalid one.

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `from_other` | `NewSimulcastFromOther(<this selector>)`, the steps after it use the new one | none | none |
| `set_temporal_layer_selector` | `SetTemporalLayerSelector(tls)` | `"vp8"` for `NewVP8`, `"null"` for `NewNull`, `null` for none | none |
| `set_enable_start_at_desired_quality` | the method of that name | boolean | none |
| `set_max`, `set_target`, `set_max_seen`, `set_current` | the method of that name | layer | none |
| `set_max_spatial`, `set_max_temporal`, `set_max_seen_spatial`, `set_max_seen_temporal`, `set_request_spatial` | the method of that name | number | none |
| `get_max`, `get_target`, `get_max_seen`, `get_current` | the method of that name | none | layer |
| `get_request_spatial` | `GetRequestSpatial()` | none | number |
| `is_overshoot_okay` | `IsOvershootOkay()` | none | boolean |
| `check_sync` | `CheckSync()` | none | `locked`, `layer` |
| `select` | `Select(extPkt, layer)` | `extPkt.IsKeyFrame`, `extPkt.Temporal`, `extPkt.Packet.Marker`, `layer` | `IsSelected`, `IsRelevant`, `IsSwitching`, `IsResuming`, `RTPMarker` |
| `select_temporal` | `SelectTemporal(extPkt)` | `extPkt.Temporal`, `extPkt.VP8` as `[is_key_frame, s, y]` or `null`, `extPkt.Packet.Marker` | the temporal layer of the packet |
| `rollback` | `Rollback()` | none | none |

The bytes of the dependency descriptor in the result of `Select` are always empty here and not recorded.

Dump: `selector` (`null` or `simulcast`), `tls` (`"vp8"`, `"null"` or `null`), `max_layer`, `max_seen_layer`, `target_layer`, `previous_target_layer`,
`request_spatial`, `current_layer`, `previous_layer`, `enable_start_at_desired_quality`.

```json
{"id":"videolayerselector/stream/000000","init":{"selector":"null"},"steps":[["set_max_temporal",3,"=>"],["set_enable_start_at_desired_quality",false,"=>"],["from_other","=>"],["set_temporal_layer_selector","vp8","=>"],["set_max",[2,3],"=>"],["set_max_seen",[2,2],"=>"],["set_target",[2,2],"=>"],["set_request_spatial",2,"=>"],["select",false,0,false,0,"=>",false,false,false,false,false],["select",false,0,true,0,"=>",false,false,false,false,true],["select",false,0,true,1,"=>",false,false,false,false,true],["select",true,0,true,2,"=>",true,false,true,true,true],["select_temporal",0,[true,true,false],true,"=>",2],["select",false,2,false,0,"=>",false,false,false,false,false]],"state":[],"final":{"selector":"simulcast","tls":"vp8","max_layer":[1,3],"max_seen_layer":[2,2],"target_layer":[1,1],"previous_target_layer":[1,1],"request_spatial":1,"current_layer":[1,1],"previous_layer":[-1,-1],"enable_start_at_desired_quality":false}}
```

## A probe cluster

The parts about probing write `ProbeClusterInfo` as an object, as an input and as an output:
`{"id":…,"created_at":…,"goal":{…},"result":{…}}`. The empty one, `ProbeClusterInfoInvalid`, is `null`.

- `goal`: `available_bandwidth_bps`, `expected_usage_bps`, `desired_bps`, `duration`, `desired_bytes`.
- `result`: `start_time`, `end_time`, `packets_probe`, `bytes_probe`, `packets_non_probe_primary`, `bytes_non_probe_primary`, `packets_non_probe_rtx`,
  `bytes_non_probe_rtx`, `is_completed`.

`created_at`, `start_time` and `end_time` are times of the case, or `null` when they are not set. Go keeps the last two as a number with 0 for that.

## Part `proberegulator`

Go: `pkg/sfu/ccutils/probe_regulator.go`. `init` is `{"now":…,"config":{…}}` with `base_interval`, `backoff_factor` (float), `max_interval`, `min_duration`,
`max_duration`, `duration_increase_factor` (float).

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `can_probe` | `CanProbe()` | now | boolean |
| `probe_duration` | `ProbeDuration()` | now | nanoseconds |
| `probe_signal` | `ProbeSignal(probeSignal, baseTime)` | now, `inconclusive`, `congesting` or `not_congesting`, a time or `null` for Go's zero time | none |

Dump: `probe_interval`, `probe_duration`, `next_probe_earliest_at`.

```json
{"id":"proberegulator/earliest/000000","init":{"now":0,"config":{"base_interval":3000000000,"backoff_factor":"1.5","max_interval":120000000000,"min_duration":200000000,"max_duration":20000000000,"duration_increase_factor":"1.5"}},"steps":[["can_probe",0,"=>",false],["probe_duration",0,"=>",200000000],["can_probe",1,"=>",true],["probe_duration",1,"=>",200000000],["probe_signal",1,"not_congesting",null,"=>"],["can_probe",3000000000,"=>",false],["can_probe",3000000001,"=>",false],["can_probe",3000000002,"=>",true]],"state":[],"final":{"probe_interval":10125000000,"probe_duration":200000000,"next_probe_earliest_at":-161374999993}}
```

## Part `probecontroller`

Go: `pkg/sfu/bwe/remotebwe/probe_controller.go`. `init` is `{"now":…}`: `newProbeController` with the default config.

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `update_rtt` | `UpdateRTT(rtt)` | now, seconds as a float | none |
| `get_rtt` | `GetRTT()` | now | float |
| `can_probe`, `is_in_probe` | `CanProbe()`, `IsInProbe()` | now | boolean |
| `probe_duration` | `ProbeDuration()` | now | nanoseconds |
| `probe_cluster_starting`, `probe_cluster_done` | the method of that name | now, cluster | none |
| `probe_cluster_is_goal_reached` | `ProbeClusterIsGoalReached(estimate)` | now, estimate | boolean |
| `maybe_finalize_probe` | `MaybeFinalizeProbe()` | now | cluster, whether there is a result |
| `probe_signal` | `ProbeSignal(probeSignal, baseTime)` | as in part `proberegulator` | none |

Dump: `state` (`none`, `probing` or `hangover`), `state_switched_at`, `pci` (a cluster), `rtt` (float), `probe_regulator` as in part `proberegulator`.

```json
{"id":"probecontroller/settle_limit/000000","init":{"now":2000000},"steps":[["update_rtt",2000000,"0.07","=>"],["probe_duration",2000000,"=>",200000000],["probe_cluster_starting",2000000,{"id":1,"created_at":1525709,"goal":{"available_bandwidth_bps":2973973,"expected_usage_bps":2925031,"desired_bps":4182794,"duration":200000000,"desired_bytes":104570},"result":{"start_time":null,"end_time":null,"packets_probe":0,"bytes_probe":0,"packets_non_probe_primary":0,"bytes_non_probe_primary":0,"packets_non_probe_rtx":0,"bytes_non_probe_rtx":0,"is_completed":false}},"=>"],["probe_cluster_done",363015861,{"id":1,"created_at":1525709,"goal":{"available_bandwidth_bps":2973973,"expected_usage_bps":2925031,"desired_bps":4182794,"duration":200000000,"desired_bytes":104570},"result":{"start_time":2000000,"end_time":363015861,"packets_probe":21,"bytes_probe":5775,"packets_non_probe_primary":71,"bytes_non_probe_primary":54102,"packets_non_probe_rtx":2,"bytes_non_probe_rtx":818,"is_completed":true}},"=>"],["maybe_finalize_probe",713015860,"=>",null,false],["is_in_probe",713015860,"=>",true]],"state":[],"final":{"state":"none","state_switched_at":7677945204,"pci":{"id":5,"created_at":2437390416,"goal":{"available_bandwidth_bps":1089272,"expected_usage_bps":1047991,"desired_bps":1477667,"duration":200000000,"desired_bytes":36942},"result":{"start_time":2437571595,"end_time":2677945204,"packets_probe":34,"bytes_probe":9350,"packets_non_probe_primary":75,"bytes_non_probe_primary":53025,"packets_non_probe_rtx":3,"bytes_non_probe_rtx":2334,"is_completed":false}},"rtt":"4.6062625","probe_regulator":{"probe_interval":3000000000,"probe_duration":200000000,"next_probe_earliest_at":2000000}}}
```

## Part `probeobserver`

Go: `pkg/sfu/pacer/probe_observer.go`. `init` is `{"now":…}`: `NewProbeObserver(logger)`, then `SetPacerProbeObserverListener`.

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `start_probe_cluster` | `StartProbeCluster(pci)` | now, cluster | calls |
| `end_probe_cluster` | `EndProbeCluster(probeClusterId)` | now, id | calls, cluster |
| `record_packet` | `RecordPacket(size, isRTX, probeClusterId, isProbe)` | now, `size`, `isRTX`, `probeClusterId`, `isProbe` | calls |

`calls` is the array of the ids given to `OnPacerProbeObserverClusterComplete` in this step.

Dump: `is_in_probe`, `pci` (a cluster).

```json
{"id":"probeobserver/time_last/000000","init":{"now":1},"steps":[["start_probe_cluster",1,{"id":1,"created_at":1,"goal":{"available_bandwidth_bps":380907,"expected_usage_bps":373637,"desired_bps":573637,"duration":284000000,"desired_bytes":20365},"result":{"start_time":null,"end_time":null,"packets_probe":0,"bytes_probe":0,"packets_non_probe_primary":0,"bytes_non_probe_primary":0,"packets_non_probe_rtx":0,"bytes_non_probe_rtx":0,"is_completed":false}},"=>",[]],["record_packet",1,20365,false,1,false,"=>",[]],["record_packet",284000000,100,false,1,false,"=>",[]],["record_packet",284000002,0,false,1,true,"=>",[1]],["end_probe_cluster",284000002,1,"=>",[],{"id":1,"created_at":1,"goal":{"available_bandwidth_bps":380907,"expected_usage_bps":373637,"desired_bps":573637,"duration":284000000,"desired_bytes":20365},"result":{"start_time":1,"end_time":284000002,"packets_probe":1,"bytes_probe":0,"packets_non_probe_primary":2,"bytes_non_probe_primary":20465,"packets_non_probe_rtx":0,"bytes_non_probe_rtx":0,"is_completed":true}}]],"state":[],"final":{"is_in_probe":false,"pci":{"id":4,"created_at":3906000007,"goal":{"available_bandwidth_bps":383026,"expected_usage_bps":300744,"desired_bps":500744,"duration":0,"desired_bytes":1},"result":{"start_time":3906000007,"end_time":3906000007,"packets_probe":0,"bytes_probe":0,"packets_non_probe_primary":1,"bytes_non_probe_primary":1,"packets_non_probe_rtx":0,"bytes_non_probe_rtx":0,"is_completed":true}}}}
```

## Part `prober`

Go: `pkg/sfu/ccutils/prober.go`. `init` is `{"now":…}`: `NewProber(params)`. In Go the prober runs by itself: the first cluster starts a goroutine that wakes up
every 10 ms by a ticker until no cluster is left. A port may be driven from outside, and these cases do not say how.

Here only `advance_to` moves the clock. Every other step happens at the time reached before. Every step first gives `calls`, everything the listener heard since
the step before, up to and including the present instant, each as `[time, "probe_cluster_switch", cluster]` or `[time, "send_probe", bytesToSend]`, in order.
A wake-up at exactly the time of `advance_to` belongs to that step, so it comes before a call made at that time.

| Step | Calls | Inputs | Outputs after `calls` |
|---|---|---|---|
| `advance_to` | nothing, the time passes | the new time | none |
| `add_cluster` | `AddCluster(mode, pcg)` | `uniform` or `linear_chirp`, goal. Go computes `desired_bytes` | cluster |
| `probes_sent` | `ProbesSent(bytesSent)` | bytes | none |
| `cluster_done` | `ClusterDone(info)` | cluster | none |
| `reset` | `Reset(info)` | cluster | none |
| `is_running` | `IsRunning()` | none | boolean |
| `get_active_cluster_id` | `GetActiveClusterId()` | none | id, 0 for none |

The recorder gives the time with `testing/synctest`: it sleeps to the time of the step, and the ticker fires on the way at its exact times. After the sleep and
after each call `synctest.Wait` lets the goroutine finish what it has to do at that instant. The listener writes `mono.Now()` with each call.

One situation is left out. When the last cluster goes away, by `reset` or `cluster_done`, the goroutine sleeps on until its next wake-up, at most 10 ms, and
only then ends. A cluster added in that time starts a second goroutine next to the first, and both send for it. The stream allocator waits seconds before the
next cluster. No case adds a cluster to an empty prober within 11 ms after its last one went away.

Dump: `cluster_id` (the last number given), `clusters`, oldest first, `active_cluster` (an id or `null`). A cluster has `info`, `mode`, `base_sleep_duration`,
`num_buckets`, `bucket_idx`, `bucket` and `last_bucket` as `[expected_elapsed_duration, expected_probe_bytes_sent]` for the one at `bucket_idx` and the last,
`probe_bytes_sent`, `start_time`, `is_complete`.

```json
{"id":"prober/all_sent/000000","init":{"now":91175040931670},"steps":[["is_running","=>",[],false],["get_active_cluster_id","=>",[],0],["add_cluster","uniform",{"available_bandwidth_bps":1918256,"expected_usage_bps":1883722,"desired_bps":2863257,"duration":206000000,"desired_bytes":0},"=>",[[91175040931670,"probe_cluster_switch",{"id":1,"created_at":91175040931670,"goal":{"available_bandwidth_bps":1918256,"expected_usage_bps":1883722,"desired_bps":2863257,"duration":206000000,"desired_bytes":73729},"result":{"start_time":null,"end_time":null,"packets_probe":0,"bytes_probe":0,"packets_non_probe_primary":0,"bytes_non_probe_primary":0,"packets_non_probe_rtx":0,"bytes_non_probe_rtx":0,"is_completed":false}}],[91175040931670,"send_probe",1100]],{"id":1,"created_at":91175040931670,"goal":{"available_bandwidth_bps":1918256,"expected_usage_bps":1883722,"desired_bps":2863257,"duration":206000000,"desired_bytes":73729},"result":{"start_time":null,"end_time":null,"packets_probe":0,"bytes_probe":0,"packets_non_probe_primary":0,"bytes_non_probe_primary":0,"packets_non_probe_rtx":0,"bytes_non_probe_rtx":0,"is_completed":false}}],["probes_sent",1100,"=>",[]],["is_running","=>",[],true],["get_active_cluster_id","=>",[],1],["advance_to",91175050826933,"=>",[]],["advance_to",91175060826933,"=>",[]],["advance_to",91175070826933,"=>",[[91175060931670,"send_probe",3106]]]],"state":[],"final":{"cluster_id":1,"clusters":[],"active_cluster":null}}
```

## Part `streamtracker`

Go: `pkg/sfu/streamtracker/streamtracker.go`, `streamtracker_packet.go`, `interfaces.go`. One tracker watches one layer. `init` is
`{"now":…,"samples_required":…,"cycles_required":…,"cycle_duration":…,"bitrate_report_interval":…}`.

The first packet starts two tickers, one that checks the status and one that measures the bitrate. Both begin at the time of that packet. The first
output of each step in the table is the list of calls the tracker made in it, `[]` for none. A call is `[time, name, …]`:

- `[time, "status_changed", "active" or "stopped"]`,
- `[time, "bitrate_available"]`, when the bitrate of a temporal layer starts or ends.

**The order of two calls at the same instant.** The two tickers often meet, and Go then takes one at random. They do not touch each other's fields, so
only the order of the calls would differ. The recorder writes the status first and then the bitrate, and the port does it in this order.

| Step | Calls | Inputs | Outputs after the calls |
|---|---|---|---|
| `advance_to` | nothing, time passes | the new time | none |
| `observe` | `Observe(temporalLayer, pktSize, payloadSize, hasMarker, ts, nil)` | the first five | none |
| `set_paused` | `SetPaused(paused)` | boolean | none |
| `reset`, `stop` | `Reset()`, `Stop()` | none | none |

Two steps only read and have no list of calls: `status` gives `"active"` or `"stopped"`, and `bitrate_temporal_cumulative` gives
`BitrateTemporalCumulative()`, four numbers.

A tick at the time of an `advance_to` belongs to that step. A packet in the next step at the same time comes after the tick.

The dump holds the fields of the tracker and of `StreamTrackerPacket` in one object, and `bitrate_temporal_cumulative`. `generation` counts the resets,
pauses and the stop. A goroutine of an older generation ends at its next tick and does nothing more. `invalid_temporal_layer` counts the warning for a temporal layer above 3.
A pause keeps the bytes and the bitrates, and the end of the pause clears them.

```json
{"id":"streamtracker/start_stop/000000","init":{"now":500103442587602,"samples_required":1,"cycles_required":4,"cycle_duration":500000000,"bitrate_report_interval":1000000000},"steps":[["bitrate_temporal_cumulative","=>",[0,0,0,0]],["status","=>","stopped"],["advance_to",500103723587602,"=>",[]],["observe",0,67,40,true,436800953,"=>",[[500103723587602,"status_changed","active"]]],["advance_to",500103890254268,"=>",[]],["observe",2,1183,1154,true,436803953,"=>",[]],["advance_to",500104223587602,"=>",[]],["observe",1,720,691,true,436806953,"=>",[]],["advance_to",500104723587602,"=>",[[500104723587602,"bitrate_available"]]],["observe",2,933,910,true,436809953,"=>",[]],["advance_to",500104890254268,"=>",[]],["observe",0,362,322,false,436812953,"=>",[]],["advance_to",500105223587602,"=>",[]],["observe",2,964,944,false,436815953,"=>",[]]],"state":[],"final":{"paused":false,"generation":1,"status":"stopped","last_notified_status":"stopped","last_bitrate_report":500106723587602,"bytes_for_bitrate":[0,0,0,0],"bitrate":[0,0,7360,0],"is_stopped":true,"count_since_last":0,"initialized":true,"cycle_count":0,"bitrate_temporal_cumulative":[0,0,0,0],"invalid_temporal_layer":0}}
```

## Part `trackermanager`

Go: `pkg/sfu/streamtrackermanager.go` without the dependency descriptor, with the real trackers of the part before. It is built as a receiver builds it,
from a `TrackInfo` for VP8 with one stream per layer, and started. Nothing of LiveKit is replaced: the recorder is the listener, and the logger writes nothing.
`init` is `{"now":…,"source":"camera", "screen_share" or "unknown","track":{"layers":[…],"muted":…}}`. `track` is what the manager reads of a `TrackInfo`:
the spatial layers it lists, and whether the track is muted. In the profile `one_stream` it also has `"one_stream":true`: the `TrackInfo` then says that all
layers are in one stream (`MULTIPLE_SPATIAL_LAYERS_PER_STREAM`).

The first output of a step that can cause calls is their list, as in the part before. The names: `available_layers_changed`,
`bitrate_available` (Go: `OnBitrateAvailabilityChanged`), `max_published_layer_changed` with the layer, `max_temporal_layer_seen_changed` with the layer,
`max_available_layer_changed` with the layer, `bitrate_report` with the available layers and the bitrates.

| Step | Calls | Inputs | Outputs after the calls |
|---|---|---|---|
| `advance_to` | nothing, time passes | the new time | none |
| `add_tracker` | `AddTracker(layer)` | layer | whether there is a tracker |
| `observe` | `Observe` of the tracker of that layer | layer, temporal layer, packet size, payload size, number of packets. It is called that many times at the same instant | none |
| `remove_tracker` | `RemoveTracker(layer)` | layer | none |
| `remove_all_trackers` | `RemoveAllTrackers()` | none | none |
| `update_track_info` | `UpdateTrackInfo(ti)` | `track` as in `init` | none |
| `set_max_expected_spatial_layer` | `SetMaxExpectedSpatialLayer(layer)` | layer | the value before |
| `close` | `Close()` | none | none |

Steps that only read and have no list of calls: `get_layered_bitrate` (the available layers, the bitrates), `distance_to_desired`,
`get_max_published_layer`, `get_max_temporal_layer_seen`, and `has_tracker` with a layer, which says whether `GetTracker(layer)` gives one. Bitrates are three lists, one per spatial layer, of four numbers, one per temporal layer.

- The manager measures every second from the time it was started. **No two ticks of different layers, or of a layer and the manager, meet in a case.** Go would
  take them in a random order, and here the order can change the outcome. The recorder refuses an input that would let them meet. The two tickers of one layer do meet, with the order of the part before.
- Layers outside 0 to 2 occur only in `add_tracker` and `has_tracker`. In the other calls Go would panic and keep its lock, and the receiver never sends them.
- In the dump `trackers` has the dump of each tracker, or `null`.

```json
{"id":"trackermanager/start/000000","init":{"now":1023466704513587,"source":"camera","track":{"layers":[0,1,2],"muted":false}},"steps":[["get_layered_bitrate","=>",[],[[0,0,0,0],[0,0,0,0],[0,0,0,0]]],["distance_to_desired","=>","0"],["get_max_published_layer","=>",-1],["get_max_temporal_layer_seen","=>",-1],["advance_to",1023467354513587,"=>",[]],["add_tracker",0,"=>",[[1023467354513587,"max_published_layer_changed",0]],true],["observe",0,0,220,192,6,"=>",[[1023467354513587,"available_layers_changed"],[1023467354513587,"max_available_layer_changed",0]]],["observe",0,2,485,457,7,"=>",[]],["observe",0,1,221,193,7,"=>",[]],["advance_to",1023467404513587,"=>",[]],["advance_to",1023467454513587,"=>",[]],["advance_to",1023467504513587,"=>",[]]],"state":[],"final":{"muted":false,"max_published_layer":2,"max_temporal_layer_seen":2,"trackers":[{"paused":false,"generation":0,"status":"active","last_notified_status":"active","last_bitrate_report":1023470354513587,"bytes_for_bitrate":[0,0,0,0],"bitrate":[59568,87864,107016,0],"is_stopped":false,"count_since_last":0,"initialized":true,"cycle_count":6,"bitrate_temporal_cumulative":[59568,147432,254448,0]},{"paused":false,"generation":0,"status":"active","last_notified_status":"active","last_bitrate_report":1023469904513587,"bytes_for_bitrate":[2253,2284,2592,0],"bitrate":[39720,34976,29136,0],"is_stopped":false,"count_since_last":10,"initialized":true,"cycle_count":4,"bitrate_temporal_cumulative":[39720,74696,103832,0]},{"paused":false,"generation":0,"status":"active","last_notified_status":"active","last_bitrate_report":1023469954513587,"bytes_for_bitrate":[2772,5976,7184,0],"bitrate":[104160,69824,104256,0],"is_stopped":false,"count_since_last":23,"initialized":true,"cycle_count":2,"bitrate_temporal_cumulative":[104160,173984,278240,0]}],"available_layers":[0,1,2],"max_expected_layer":2,"closed":false,"invalid_temporal_layer":0}}
```

## Part `keyframelimit`

Go: two places, driven one at a time. `init` is `{"now":…,"object":"requester" or "throttle","layer":…}`.
The times of a case are offsets, in nanoseconds, on a clock that starts at the beginning of the year 2000. So the time 0 of a case is not the time 0 of Go,
which the throttle reads as "never asked".

**The requester** is `keyFrameRequester` (`downtrack.go:986`) of a subscribed track. The recorder runs it on a `DownTrack` that has only the fields the method reads:
the forwarder, the statistics with the round trip time, the flag that packets can be sent, and a receiver that writes down the requests. No transport is needed.
The first output of each step is the list of requests, `[time, "send_pli", layer, force]`.

| Step | Does | Inputs | Outputs after the requests |
|---|---|---|---|
| `advance_to` | time passes | the new time | none |
| `set_layers` | sets the layer that is forwarded and the one that is asked for | current, request, -1 for none | `CheckSync()`: locked, layer |
| `set_writable` | whether the track can send | boolean | none |
| `set_rtt` | the round trip time | milliseconds | none |
| `post_event` | `postKeyFrameRequestEvent()` | none | none |

The dump has `wakeups`, the number of times the loop ran. An event or the timer wakes it. It asks for a key frame when a layer is wanted, not locked, and the
track can send. It sets the timer again while a layer is wanted and not locked, to twice the round trip time between 200 and 1000 ms, read at that moment.
The part of the loop that belongs to the option `enableStartAtDesiredQuality` does not run here. The profile `grace` of `forwarderalloc` has its decisions.

**The throttle** is `SendPLI` of the receive buffer (`buffer/buffer_base.go:716`), set up by `setupBuffer` of the receiver for the layer in `init`, which gives it
its time (`receiver_base.go:757`). The buffer's own requests after a start (`seedKeyFrame`) are switched off.

| Step | Calls | Inputs | Outputs |
|---|---|---|---|
| `advance_to` | nothing, time passes | the new time | none |
| `send_pli` | `SendPLI(force)` | boolean | the number of requests that went out, 0 or 1 |
| `restart_stream` | `RestartStream(…)` | none | none |

The dump has `throttle` and `last_pli_at`, `null` while no request went out since the start of the stream.

```json
{"id":"keyframelimit/requester_events/000000","init":{"now":0,"object":"requester","layer":0},"steps":[["set_rtt",150,"=>",[]],["set_layers",-1,2,"=>",[],false,2],["post_event","=>",[]],["advance_to",700000000,"=>",[]],["set_writable",true,"=>",[]],["advance_to",1400000000,"=>",[[900000000,"send_pli",2,false],[1200000000,"send_pli",2,false]]],["post_event","=>",[[1400000000,"send_pli",2,false]]],["advance_to",2000000000,"=>",[[1700000000,"send_pli",2,false],[2000000000,"send_pli",2,false]]]],"state":[],"final":{"wakeups":25}}
```

## Part `forwarderalloc`

Go: `pkg/sfu/forwarder.go`, the methods that decide which layer a subscriber gets (lines 889 to 1783 and 2524 to 2641, and the setters they depend on). `init` is
`{"now":…,"kind":"video" or "audio","codec":"vp8", "opus" or null,"enable_start_at_desired_quality":…}`. With a codec, `DetermineCodec` was called once.
Without one the selector is the null selector. In the profile `not_opportunistic` it also has `"disable_opportunistic_allocation":true`, a flag of `NewForwarder` that LiveKit
leaves off (`downtrack.go:444`). No packet is forwarded, so the state for that stays as it was at the start and is not in the dump.

Written forms:

- a layer: `[spatial, temporal]`, -1 for none,
- bitrates: three lists, one per spatial layer, of four numbers, one per temporal layer,
- an allocation: `[pause_reason, is_deficient, bandwidth_requested, bandwidth_delta, bandwidth_needed, bitrates, target_layer, request_layer_spatial, max_layer, distance_to_desired]`,
  the fields of `VideoAllocation` in their order. Pause reasons: `none`, `muted`, `pub_muted`, `feed_dry`, `bandwidth`,
- a transition: `[from, to, bandwidth_delta]`.

| Step | Inputs | Outputs |
|---|---|---|
| `advance_to` | the new time | none |
| `set_current` | layer | none. It stands for a packet: the selector sets the current layer when it forwards one |
| `mute` | muted, `isSubscribeMutable` | changed |
| `pub_mute` | muted | changed |
| `set_max_spatial_layer`, `set_max_temporal_layer` | number | changed, the highest layer |
| `set_max_published_layer`, `set_max_temporal_layer_seen` | number | changed |
| `check_sync` | none | locked, layer |
| `resync` | none | none |
| `is_deficient`, `pause_reason` | none | the value |
| `bandwidth_requested`, `get_optimal_bandwidth_needed` | bitrates | bits per second |
| `distance_to_desired` | available layers, bitrates | the distance |
| `allocate_optimal` | available layers, bitrates, allow overshoot, hold | allocation |
| `provisional_allocate_prepare` | available layers, bitrates | none |
| `provisional_allocate_reset` | none | none |
| `provisional_allocate` | capacity, layer, allow pause, allow overshoot | allocated, the bits per second it takes |
| `provisional_allocate_get_cooperative_transition` | allow overshoot | transition, available layers, bitrates |
| `provisional_allocate_get_best_weighted_transition` | none | transition, available layers, bitrates |
| `provisional_allocate_commit` | none | allocation |
| `allocate_next_higher` | capacity, available layers, bitrates, allow overshoot | allocation, whether it was raised |
| `get_next_higher_transition` | bitrates, allow overshoot | transition, whether there is one |
| `pause` | available layers, bitrates | allocation |
| `maybe_expire_acquire_grace`, `needs_periodic_sync_check` | none | boolean |

`vls` in the dump is the layer selector, with the names of the part `videolayerselector` except `tls`, which is not in this dump. `provisional` is `null` before the first prepare.
`acquire_deadline` is `null` when no deadline is set. The methods divide with `f32` in one place, the value of a transition (`forwarder.go:1411`).

```json
{"id":"forwarderalloc/capacity/000000","init":{"now":662208060399255,"kind":"video","codec":"vp8","enable_start_at_desired_quality":false},"steps":[["set_max_published_layer",2,"=>",true],["set_max_temporal_layer_seen",3,"=>",true],["set_max_spatial_layer",2,"=>",true,[2,3]],["set_max_spatial_layer",1,"=>",true,[1,3]],["provisional_allocate_prepare",[0,1,2],[[74000,111000,148000,185000],[74000,111000,148000,185000],[801600,1202400,1603200,2004000]],"=>"],["provisional_allocate",0,[0,0],false,false,"=>",true,74000],["provisional_allocate",0,[0,1],false,false,"=>",false,0],["provisional_allocate",0,[0,2],false,false,"=>",false,0]],"state":[],"final":{"muted":false,"pub_muted":false,"resume_behind_threshold":"0","acquire_deadline":null,"enable_start_at_desired_quality":false,"provisional":{"muted":false,"pub_muted":false,"max_seen_layer":[2,3],"available_layers":[0,1,2],"bitrates":[[74000,111000,148000,185000],[74000,111000,148000,185000],[801600,1202400,1603200,2004000]],"max_layer":[1,3],"current_layer":[1,0],"allocated_layer":[0,0]},"last_allocation":["none",true,74000,0,185000,[[74000,111000,148000,185000],[74000,111000,148000,185000],[801600,1202400,1603200,2004000]],[0,0],0,[1,3],"1.75"],"vls":{"selector":"simulcast","max_layer":[1,3],"max_seen_layer":[2,3],"target_layer":[0,0],"previous_target_layer":[0,0],"request_spatial":0,"current_layer":[1,0],"previous_layer":[-1,-1],"enable_start_at_desired_quality":false}}}
```

## Part `streamallocator`

An allocation is written as in part `forwarderalloc`.

Go: `streamallocator.go`, `track.go`, `streamstateupdate.go`, with the real `RemoteBWE` (default config), the real `Prober`, the real `ProbeObserver` and one real
`Forwarder` per track (VP8, built as in part `forwarderalloc`). Fakes: the down track (it holds the forwarder, a table of layers and rates, the NACK totals), the
pacer around the observer, the round trip time. The bodies of the fake down track are those of `downtrack.go:1791-1885`.

The copy of the Go code differs from LiveKit in the edits of this list and in nothing else. A script makes them and stops when a place
is not there exactly as often as expected.

| Edit | Lines in Go | Why no decision changes |
|---|---|---|
| `sort.Stable` for `sort.Sort`, and `shadowVideoTracksLocked` keeps the tracks in the order of adding. An id that is added again keeps its place | `streamallocator.go:1401`, `:1416`, `:1431`, `:1436-1441` | Go takes the order from a map and an unstable sort, so each order recorded is one Go can give |
| `oraclePing(…)` for `go s.ping(…)`, and `OracleProberRun(p)` for `go p.run()`. The recorder runs both, in the order below | `streamallocator.go:289`, `:914`, `:916`, `ccutils/prober.go:273` | The recorder posts the same event and calls the same `getFrontCluster`, `Process` and `popFrontCluster` at the same times. Only the order at one instant is fixed |
| `oracleDownTrack` for `*sfu.DownTrack` in the two files | `streamallocator.go:321`, `:346`, `:360`, `:390`, `:473`, `:504` to `:548` (7), `:580`, `:600`, `:611`, `track.go:26`, `:44`, `:108` | An interface with the methods the two files call. A type name decides nothing |
| `postEvent` tells the recorder: one line where an event is posted, two at the start of the function that handles it | `streamallocator.go:644-645` | The three lines only write down the event |

**Order.** A wake-up at time `now` repeats this until nothing is due: take the earlier of the next ping and the next prober run that is not after `now`, the ping when both are
due at the same instant, run it, drain the queue. The prober also runs once right after a handler that added a cluster, before the next event.
After a ping its next time is the first point of its 15 s or 100 ms grid after `now`, so several overdue pings are one. After a prober run it is `now` + 10 ms.
A change of state starts a new grid at `now`. After an entry call the queue is drained at once.

**Steps.** A track is `[id, instance]`, for example `["t0",1]`. `init` is `{"now":…,"enabled":…,"allow_pause":…,"min_channel_capacity":…,"disable_estimation_unmanaged_tracks":…}`.

Steps that only set up what the allocator will find. They have no outputs unless named:

| Step | Inputs |
|---|---|
| `new_track` | track. It has a forwarder and no layers yet |
| `set_layers` | track, available layers, rates |
| `set_nack_stats` | track, total packets, total repeated NACKs |
| `set_rtt` | seconds as a float, or `null` for none |
| `set_ssrcs` | track, the SSRC of its media, the SSRC of its resent packets |
| `set_probe_write` | track, share in percent, packet size: how the down track answers a probe. The answers are in the calls, so a port only plays them back |
| `forwarder` | track, a step name of part `forwarderalloc`, its inputs. The outputs are those of that step. LiveKit's down track calls the allocator when they say "changed"; here that call is a step of its own |

Entry calls. The outputs are the answer if there is one, then `calls`, what the entry call did itself, then `events`, what the drain after it handled:

| Step | Inputs | Answer |
|---|---|---|
| `start`, `stop` | none | |
| `add_track` | track, `camera` or `screen_share`, priority, is multi layered, publisher id | the active cluster id |
| `remove_track` | track | |
| `set_track_priority` | track, priority | |
| `set_allow_pause` | boolean | |
| `set_channel_capacity` | bits per second | |
| `on_remb` | bits per second | |
| `on_remb_all` | bits per second, SSRCs. Every down track that was added calls `OnREMB` with this one report, in the order of adding, as they do in LiveKit. A port that takes a REMB once takes it once here. Where Go then drops a report that the port takes, see D-12 in `docs/port/livekit-differences.md` | |
| `on_available_layers_changed`, `on_bitrate_availability_changed`, `on_max_published_spatial_changed`, `on_max_published_temporal_changed`, `on_subscription_changed`, `on_resume` | track | |
| `on_subscribed_layer_changed` | track, layer | |
| `is_subscribe_mutable` | track | boolean |
| `send_packets` | track, number, size, is RTX. Media that leaves through the pacer. It can complete a cluster, which is the entry call `on_pacer_probe_observer_cluster_complete` | the id of the completed cluster or `null` |
| `advance_to` | the new time. Wakes up at every due instant on the way | |
| `wake_late` | the new time. The time jumps there and there is one wake-up | |
| `hold` | none. The entry calls after it only fill the queue, as several calls before one `process` do. No time passes. No outputs | |
| `release` | none. The queue is drained | |
| `state` | none. Only the output below | the full dump |

**An event** is written as
`{"at":…,"event":name,"in":value,"calls":[…],"after":[state, committed capacity, active cluster id, goal reached, congesting, next ping, ping interval, tracks, queue]}`

| `event` | `in` |
|---|---|
| `allocate_track`, `resume` | track id |
| `allocate_all_tracks`, `adjust_state` | `null` |
| `estimate`, `set_channel_capacity`, `send_probe` | number |
| `periodic_ping` | how many pings this stands for. Pings one after another without a call, a new event or a change of `after` other than the next ping are one record, with the time and the `after` of the last |
| `probe_cluster_switch` | cluster |
| `pacer_probe_observer_cluster_complete` | cluster id |
| `set_allow_pause` | boolean |
| `congestion_state_change` | `[from, to, capacity]` |

`after` is taken when the handler is done and, if it added a cluster, the prober has run. `state` is `stable` or `deficient`,
`tracks` has `[track id, stream state, is dirty]` for each track in order, `queue` the names of the events that wait.

`calls`, in the order they are made:

| Call | Values |
|---|---|
| `on_allocation` | track id, allocation, whether the key frame requester is woken |
| `write_probe_packets` | track id, bytes wanted, bytes sent, the id of the cluster it completed or `null` |
| `set_probe_cluster_id` | track id, cluster id |
| `swap_probe_cluster_id` | track id, from, to |
| `start_probe_cluster` | cluster |
| `end_probe_cluster` | cluster id, the cluster it answers |
| `nack_stats` | track id, total packets, total repeated NACKs |
| `rtt` | seconds or `null` |
| `time_since_last_sent_packet` | nanoseconds |
| `stream_state_change` | list of `[publisher id, track id, "active" or "paused"]` |

A case in which a forwarder panics is not recorded, and no generator aims at one.

Reads of layers and of the forwarder are not recorded, because their number depends on the sort and on arguments of log lines.

**The full dump.** After every 16th step, at the end, and in the step `state`:

- `state`, `enabled`, `allow_pause`, `committed_channel_capacity`, `overridden_channel_capacity`, `is_allocate_all_pending`, `active_probe_cluster_id`,
  `active_probe_goal_reached`, `active_probe_congesting`, `last_rtt_time`, `queue`, `ping` (`{"next":…,"interval":…}`, `null` before `start` and after `stop`),
- `tracks`, in their order: `track`, `publisher`, `source`, `is_multi_layered`, `priority`, `is_managed`, `max_layer`, `total_packets`, `total_repeated_nacks`, `is_dirty`,
  `stream_state` (`inactive`, `active`, `paused`), `probe_cluster_id` (of the down track), `forwarder` (`current_layer`, `target_layer`, `max_layer`, `request_spatial`,
  `is_deficient`, `pause_reason`),
- `bwe`: the dump of part `remotebwe` with `probe_controller`,
- `prober`: the dump of part `prober`, and `next_run`, `null` when none is due,
- `pacer`: `cluster` (what the observer holds), `is_in_probe`, `last_sent_at` (`null` before the first packet).

Not in the dump: the SSRC the allocator tracks for REMB. All fake tracks have the same one, unless `set_ssrcs` gives them others.

The final dump is that of the whole case.

```json
{"id":"streamallocator/join/000000","init":{"now":0,"enabled":true,"allow_pause":false,"min_channel_capacity":0,"disable_estimation_unmanaged_tracks":false},"steps":[["start","=>",[],[]],["new_track",["t0",1],"=>"],["set_rtt","0.059","=>"],["forwarder",["t0",1],"set_max_spatial_layer",2,"=>",true,[2,3]],["forwarder",["t0",1],"set_max_temporal_layer",3,"=>",false,[2,3]],["add_track",["t0",1],"camera",0,true,"p0","=>",0,[],[{"at":0,"event":"allocate_track","in":"t0","calls":[["on_allocation","t0",["feed_dry",false,0,0,0,[[0,0,0,0],[0,0,0,0],[0,0,0,0]],[-1,-1],-1,[2,3],"0"],true]],"after":["stable",0,0,false,false,15000000000,15000000000,[["t0","inactive",false]],[]]}]],["advance_to",300000000,"=>",[],[]],["set_layers",["t0",1],[0],[[0,0,0,0],[0,0,0,0],[0,0,0,0]],"=>"],["on_available_layers_changed",["t0",1],"=>",[],[{"at":300000000,"event":"allocate_track","in":"t0","calls":[["on_allocation","t0",["feed_dry",false,0,0,0,[[0,0,0,0],[0,0,0,0],[0,0,0,0]],[-1,-1],-1,[2,3],"0"],true]],"after":["stable",0,0,false,false,15000000000,15000000000,[["t0","inactive",false]],[]]}]]],"state":[],"final":{"state":"stable","enabled":true,"allow_pause":false,"committed_channel_capacity":0,"overridden_channel_capacity":0,"is_allocate_all_pending":false,"active_probe_cluster_id":0,"active_probe_goal_reached":false,"active_probe_congesting":false,"last_rtt_time":-30000000000,"queue":[],"ping":{"next":15000000000,"interval":15000000000},"tracks":[{"track":["t0",1],"publisher":"p0","source":"camera","is_multi_layered":true,"priority":1,"is_managed":true,"max_layer":[1,3],"total_packets":469,"total_repeated_nacks":0,"is_dirty":false,"stream_state":"active","probe_cluster_id":0,"forwarder":{"current_layer":[2,3],"target_layer":[2,3],"max_layer":[2,3],"request_spatial":2,"is_deficient":false,"pause_reason":"none"}}],"bwe":{"last_received_estimate":6302510,"last_expected_bandwidth_usage":2064000,"committed_channel_capacity":100000000,"congestion_state":"none","congestion_state_switched_at":0,"rtt":"0.07","channel_observer":{"estimate_trend":{"start_time":0,"num_samples":4,"samples":[[6302510,3993065322]],"lowest_value":6302510,"highest_value":6302510,"direction":"inconclusive"},"nack_tracker":{"window_start_time":null,"packets":0,"repeated_nacks":0}},"probe_controller":{"state":"none","state_switched_at":0,"pci":null,"rtt":"0.07","probe_regulator":{"probe_interval":3000000000,"probe_duration":200000000,"next_probe_earliest_at":0}}},"prober":{"cluster_id":0,"clusters":[],"active_cluster":null,"next_run":null},"pacer":{"cluster":null,"is_in_probe":false,"last_sent_at":4000000000}}}
```

## Part `forwarder`

Go: `pkg/sfu/forwarder.go` as a whole, so the methods of part `forwarderalloc` and those that rewrite packets work on the same state. With it runs the part of
`rtpstats.RTPStatsSender` that says which RTP time is expected now (`rtpstats_sender.go:851`). `init` is
`{"now":…,"kind":"video" or "audio","codec":"vp8" or "opus","enable_start_at_desired_quality":…}`: `vp8` with `video`, `opus` with `audio`.
The runner builds both as `NewDownTrack` and `Bind` do (`downtrack.go:430`, `:440`, `:616`, `:626`): `SetClockRate` of the statistics with the clock rate of the codec, 90000
or 48000, then `DetermineCodec` without header extensions and with the mode `one_spatial_layer_per_stream`. No step stands for these two calls.

All steps of part `forwarderalloc` but `set_current` are steps here too, with the same inputs and outputs. The others are:

| Step | Inputs | Outputs |
|---|---|---|
| `get_translation_params` | layer, packet | error, then: should drop, is starting, is resuming, is switching, marker, is end of layer frame, pad dropped slot, order, extended sequence number, extended RTP time, incoming header size, codec bytes. After an error none of these |
| `set_ref_sender_report` | layer, report or `null` | none |
| `get_sender_report_params` | none | layer, is single stream, RTP time offset, report or `null` |
| `get_sn_ts_for_padding` | number, frame rate, force marker, seed | start numbers, error, `[[sequence number, RTP time],…]`. After an error no list |
| `get_sn_ts_for_blank_frames` | frame rate, number of packets, seed | start numbers, error, `[[sequence number, RTP time],…]`, frame end needed. After an error none of the last two |
| `get_padding` | frame end needed | error, bytes. The null munger of `opus` gives `null, ""` |
| `filter_rtx` | sequence numbers | for each of the three layers whether it is not allowed. The first result of `FilterRTX` is always its input |
| `is_muted`, `is_pub_muted`, `is_any_muted` | none | the value |
| `max_layer`, `current_layer`, `target_layer` | none | layer |
| `get_max_subscribed_spatial` | none | number |
| `restart` | none | none |
| `determine_codec` | layer mode | none. `DetermineCodec` with the codec of `init`, as `ReceiverRestart` calls it after `restart` (`downtrack.go:1914`) |
| `stats_update` | time of the packet, extended sequence number, extended RTP time, marker, header size, payload size, padding size, is out of order | none |
| `maybe_adjust_first_packet_time` | report, RTP time offset | none |
| `get_expected_rtp_timestamp` | none | `GetExpectedRTPTimestamp` of the current time, `null` before the first packet |

- A packet is `[extended sequence number, extended RTP time, ssrc, payload type, marker, payload, spatial layer, temporal layer, is key frame, is out of order, arrival]`. The two layers are those
  the buffer writes into `ExtPacket.VideoLayer`: the spatial one is always -1 for VP8, and the layer a packet belongs to is the first input of the step. The temporal layer and the key
  frame flag are what the buffer reads from the payload (`buffer_base.go:1389`), and -1 and `false` for a packet without a payload and for sound.
  The payload is the VP8 descriptor and one byte of the picture, or one byte of sound. `ExtPacket.VP8` is its parsed descriptor. It is absent when the payload is
  empty and for the payload `80`, which is too short to parse. That payload is only in the profile `mixed`, and gives the error `not_vp8` when it gets to the codec munger.
- A report is `[NTP time, extended RTP time, at, at adjusted, packets, octets]`, the fields of `RTCPSenderReportState`. `RtpTimestamp` is the low 32 bits of the extended time.
- The start numbers are `[sequence number, RTP time]`, the two numbers `maybeStart` draws (`forwarder.go:2430`), or `null` when the forwarder had started and draws none. The seed is that of
  Go's `math/rand` and only makes a replay give the same numbers. A port takes the start numbers as inputs. Only these two steps draw. The first packet of a stream draws nothing: it gives
  its own numbers to the munger (`forwarder.go:1928`), so its step has no start numbers.
- The order is `contiguous`, `out_of_order`, `gap` or `duplicate`. It is `contiguous` with the numbers 0 when the munger was not asked or refused the packet.
- Errors: `padding_not_on_frame_boundary`, `not_vp8`.
- Layer modes: `unused`, `one_spatial_layer_per_stream`, `multiple_spatial_layers_per_stream`, `one_spatial_layer_per_stream_incomplete_rtcp_sr`.

`stats_update` is `RTPStatsSender.Update` and stands behind each packet that leaves, with the values the down track gives:

| After | Time of the packet | Lines of `downtrack.go` |
|---|---|---|
| `get_translation_params` that does not drop | arrival of the packet | 1228 |
| `get_translation_params` with pad dropped slot | now | 1314 |
| `get_sn_ts_for_padding`, one for each pair | now | 1419 |
| `get_sn_ts_for_blank_frames`, one for each pair. For video `get_padding` is asked before each | now | 2034 |
| the same before the first packet of a sound track, counted as padding | now | 2919 |

Behind `set_ref_sender_report` stands `get_sender_report_params`, and `maybe_adjust_first_packet_time` with its report and offset when the layer is the one it gives (`downtrack.go:2947`).
A packet arrives at the time of its step, except in the cases of `mixed` whose number divided by 4 leaves 3: there it arrived up to 8 ms earlier. Then
`first_time` is the arrival and `start_time` the time of the step.

**The last output of every step is an object with the fields of the dump that this step changed.** To know the whole state after every step:

1. Start a case with an empty object.
2. After each step put its last output into it. A value that is an object goes into the object that is there, field by field and at every depth. Any other value (a number, a
   string, `null`, an array) replaces the old one as a whole, and so does an object where no object was.
3. No field ever goes away. A field that is not in the output did not change, and the output is `{}` when nothing did.

So the first step gives the whole dump. `state` (after each 16th step) and `final` hold the whole dump as everywhere, and must be equal to what the steps gave.

Eight steps of one case. The first of them is the second of the case, the last two come later:

```json
["set_max_temporal_layer_seen",2,"=>",true,{"vls":{"max_seen_layer":[2,2]}}],
["get_sn_ts_for_padding",1,10,true,240487837135,"=>",[33554,2330005055],null,[[33555,2330005055]],{"ext_first_ts":2330005055,"pre_start_time":1000000000,"rtp_munger":{"ext_highest_incoming_sn":33553,"ext_last_sn":33555,"ext_last_ts":2330005055,"ext_second_last_sn":33554,"ext_second_last_ts":2330005055,"last_marker":true,"sn_offset":18446744073709551615,"sn_range_map":{"ranges":[[33554,0,18446744073709551615]]}},"start_pending":true,"started":true}],
["stats_update",1000000000,33555,2330005055,false,12,0,255,false,"=>",{}],
["advance_to",1100000000,"=>",{"now":1100000000}],
["get_sn_ts_for_padding",1,10,true,728792697271,"=>",null,null,[[33556,2330014055]],{"rtp_munger":{"ext_last_sn":33556,"ext_last_ts":2330014055,"ext_second_last_sn":33555,"second_last_marker":true,"sn_offset":18446744073709551614,"sn_range_map":{"ranges":[[33554,0,18446744073709551614]]},"ts_offset":18446744073709542616}}],
["stats_update",1100000000,33556,2330014055,false,12,0,255,false,"=>",{}],
["get_translation_params",0,[45067,1072496175,526885518,96,true,"90f0ab7b160400",-1,0,true,false,1572000000],"=>",null,false,true,true,true,true,false,false,"contiguous",33560,2330056535,6,"90f0ab7c1705",{"codec_munger":{"ext_last_picture_id":11132,"key_idx_offset":31,"key_idx_used":true,"last_key_idx":5,"last_tl0_pic_idx":23,"picture_id_offset":-1,"picture_id_used":true,"picture_id_wrap_handler":{"max_m_bit":true,"max_picture_id":11131},"tid_used":true,"tl0_pic_idx_offset":255,"tl0_pic_idx_used":true},"dummy_start_ts_offset":1257560360,"last_reference_payload_type":96,"last_ssrc":526885518,"last_switch_ext_incoming_ts":1072496175,"packet_temporal":2,"reference_layer_spatial":0,"rtp_munger":{"ext_highest_incoming_sn":45067,"ext_last_sn":33560,"ext_last_ts":2330056535,"ext_rtx_gate_sn":33560,"ext_second_last_sn":33559,"ext_second_last_ts":2330029055,"is_in_rtx_gate_region":true,"sn_offset":11507,"sn_range_map":{"ranges":[[45067,0,11507]]},"ts_offset":18446744072451991256},"start_pending":false,"vls":{"current_layer":[0,2]}}],
["stats_update",1572000000,33560,2330056535,true,12,7,0,false,"=>",{"stats":{"ext_start_ts":2330056535,"first_time":1572000000,"initialized":true,"start_time":1572000000}}]
```

The dump has the fields of part `forwarderalloc`, with `tls` in `vls` (as in part `videolayerselector`), and:

- `now`, the time at which the step ran, so every step has its time. A step that does not give it ran at the time of the step before it,
- `started`, `pre_start_time`, `start_pending`, `ext_first_ts`, `last_ssrc`, `last_reference_payload_type`, `last_switch_ext_incoming_ts`, `reference_layer_spatial`, `dummy_start_ts_offset`,
  `ref_video_layer_mode`, `skip_reference_ts`, `packet_temporal`,
- `ref_infos`, for each of the three layers `sender_report`, `ts_offset` and `is_ts_offset_valid`,
- `rtp_munger` as in part `rtpmunger` with its `counters`, `codec_munger` as in part `vp8munger`, `{}` for the null munger,
- `stats`: `clock_rate`, `initialized`, `start_time`, `first_time`, `ext_start_ts`, what the expected RTP time is computed from. The two times are `null` before the first packet.

A layer outside 0 to 2 is only asked while the track is muted or paused. No case has a dependency descriptor, the mode with several spatial layers in one stream, or an input on which
Go panics. When Go panics on one, the generator plays the case again with other numbers and counts it in `dropped.txt` next to the files.

| Profile | What it drives |
|---|---|
| `steady` | one layer. In every second case packets are lost, late, sent twice or padding only |
| `switch_reports` | changes of the layer with sender reports of all layers, of the first, of the others, of none, and with the mode for incomplete reports |
| `switch_wrap` | the same while the 32 bits of RTP time and the 16 bits of the sequence numbers end, with the end of RTP time just before the change or between two layers |
| `switch_refused` | a change that has to wait, so the selector is rolled back: no report of either layer, a report without an NTP time, a layer that lags, a first packet out of order |
| `alloc_between` | allocation calls between the packets of a frame, a pause, a resume, and less rate than the current layer needs |
| `mute` | mute by the subscriber and by the publisher, packets and blank frames while muted, and the first packets after |
| `restart` | a layer with a new SSRC, `resync`, and `restart` with `determine_codec` |
| `padding` | padding and blank frames before the first packet, at the end of a frame and inside of one |
| `temporal0` | the lowest of three temporal layers with packets lost, then more layers and the lowest again |
| `sound` | an Opus track: start, silence, mute, a new SSRC, `restart`. In every eighth case the first source sends padding only and another one takes its place |
| `mixed` | video, drawn from all of it, and with `enable_start_at_desired_quality` in every fifth case |
| `subscribed` | a stream that starts with a high layer and is then limited to a lower one, with a mute, a pause by the publisher or `resync` between, while the reports of the high layer are missing at first. The questions about mute and layers are asked after each change |
| `padding_gap` | padding of the publisher behind a packet that was lost, in order and late |
| `late_start` | the values the expected RTP time is computed from: a first packet that is not the oldest one, older packets and padding after it, and sender reports from before the start and two minutes after it |
