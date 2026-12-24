# Case files recorded from LiveKit's Go code

Each file holds inputs, outputs and inner states recorded from LiveKit server v1.14.1, commit
`8a74bad9688b94282ffb8f511a1f6645738886d1`, and from the `mediatransportutil` module it pins
(`v0.0.0-20261116220501-6af81419a977`). A program wrote them. Nobody typed a case, and nobody edits one.

## Files

JSON Lines, one file per part and profile: `<part>/<profile>.jsonl`. Parts: `vp8desc`, `vp8temporal`, `vp8munger`,
`rangemap`, `rtpmunger`.

Line 1 is the header:

```json
{"format":1,"part":"vp8munger","profile":"reorder","livekit":"8a74bad9688b94282ffb8f511a1f6645738886d1","go":"1.26.9","oracle":"<commit of the oracle>","seed":"0000000000000001","cases":2}
```

`seed` is 16 hex digits, or `null` in a replay of cases without one. `cases` is the number of lines after the header.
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
- Bytes are lowercase hex in a string. No bytes is `""`. An absent value is `null`.
- Keys in a dump are the Go field names in snake case.
- An ordered map of Go is an array of `[key, value]` pairs in its order, oldest first.
- A function that can fail has as first output the name of the error, or `null` when it worked. After an error name only the
  outputs this file lists for that error follow.
- `"invalid"` as the error means the Go code panicked on this input. No committed case has it. It exists for replay, and the port
  returns its error `Invalid` there and changes nothing.

## Rules the recorder keeps

- The same seed gives the same bytes. Case number n of a profile and a seed is the same whatever the count is.
- The recorded files `vp8.go`, `codecmunger.go`, `null.go` (`pkg/sfu/codecmunger/`), `rtpmunger.go`, `utils/rangemap.go`,
  `temporallayerselector/vp8.go` and, in the module, `codec/vp8.go`, `codec/helpers.go` and `IsVP8KeyFrame` of `codec/keyframe.go`
  were searched for `time.`, `rand.`, `go func`, `sync.` and `chan`: no match. They start no goroutine, read no clock and draw no random number.
- They iterate over no Go map. The ordered map (`github.com/elliotchance/orderedmap/v3`) keeps a linked list, and the dump walks that list.

## Settings

Those of production:

- Range map: size 100, keys and values `uint64` (`rtpmunger.go:76`).
- RTP munger: `NewRTPMunger(logger)` (`forwarder.go:314`). It has no other setting.
- VP8 munger: `NewVP8FromOther(NewNull())`, as `forwarder.go:316` and `:432` build it, and `NewVP8FromOther(<the VP8 munger in use>)` when the codec is determined again.
- Temporal selector: `NewVP8(logger)` (`forwarder.go:433`). It has no setting.
- A packet reaches the munger and the selector as the receive buffer hands it over without a dependency descriptor
  (`buffer/buffer_base.go:1390` to 1420): `ExtPacket.VP8` is the result of `Unmarshal`, `ExtPacket.Temporal` is its `TID`,
  `ExtPacket.IsKeyFrame` is its `IsKeyFrame`.

The examples below are recorded cases. Those of `vp8temporal`, `rangemap` and `rtpmunger` show the first steps only,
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

The example follows with the first recorded cases of this part.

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
