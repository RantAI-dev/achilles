# Deliberate differences: LiveKit server v1.14.1 and `crates/achilles-sfu`

Everything the new implementation does differently on purpose. A behaviour that differs and is not here is
to be changed in the new code. Comments in the code cite these numbers, so no number is removed or used
again. Paths in "Where" are relative to `crates/achilles-sfu/src/`, Go paths to `pkg/sfu/`.

| # | Where | Go | Rust | Why | Agreed by, date |
|---|---|---|---|---|---|
| D-1 | allocator | Sound is not counted | See D-13, which replaced this row | | plan, 24 December 2026 |
| D-2 | `streamallocator/streamallocator.rs` (`add_track`), `streamallocator/allocate.rs` (the three sorted track lists) | Tracks come out of a Go map in random order and `sort.Sort` is not stable (`streamallocator/streamallocator.go:1401`, `:1436`) | Tracks are kept in the order they were added; every sort is stable, ties stay in that order | A result that changes from run to run cannot be tested | plan, 24 December 2026 |
| D-3 | estimate and probing | | Withdrawn on 24 December 2026: the estimate from REMB and the probing are ported (`bwe/`, `ccutils/`, `pacer/`) | | plan, 24 December 2026 |
| D-4 | `streamtracker/streamtracker.rs` (`bitrate_report`, `next_tick`) | The report runs on a ticker, the time between two reports is never 0, and Go's ticker takes no interval of 0 or less | A report made 0 or less after the one before it is skipped. A ticker set up with an interval of 0 or less never ticks | A caller could pass the same time twice | plan, 24 December 2026 |
| D-5 | `streamtracker/streamtracker.rs` (`wake_up_until`), `streamtrackermanager.rs` (`process`) | Two ticks at the same instant: Go picks one at random (`streamtracker/streamtracker.go:270`) | Status first, then bitrate. In the manager the trackers go first, by layer, then the reporter | The two ticks of a tracker touch different fields; the recorded cases use the same order | plan, 24 December 2026 |
| D-6 | `forwarder/types.rs` (`ForwardError`), `forwarder/distance.rs`, `forwarder/provisional.rs`, `streamallocator/streamallocator.rs` (`Counters::check`), `streamtrackermanager.rs` (`Invalid`), `rtpmunger/mod.rs` (`Error::Invalid`) | An index out of range panics, and so does a provisional call before the first prepare | The error `Invalid` and nothing changes. A padding count too large to serve is `Invalid` too. `get_tracker` answers `None` and counts. The allocator skips the track and counts it; when the one track it is allocating fails, the pass ends there | A malformed packet or a layer number that no table has must not end the process | plan, 24 December 2026 |
| D-7 | all modules, for example `Counters` in `rtpmunger/mod.rs`, `pacer/probe_observer.rs` and `streamtrackermanager.rs` | Logs | Counters for the warnings and errors, nothing else is logged | No logging dependency in the crate | plan, 24 December 2026 |
| D-8 | `lib.rs`, and each `process` and `next_wake_up`; `bwe/remotebwe/mod.rs` (`handle_remb`), `pacer/probe_observer.rs` (`record_packet`) | Reads the clock and the random source itself, runs goroutines, takes locks and calls listeners | The time is an argument and the crate draws no random number. It starts no thread and takes no lock: the caller does the waking up. What Go tells a listener is returned | No clock or randomness inside the crate | plan, 24 December 2026 |
| D-9 | `forwarder/types.rs` (`Mime`), `forwarder/mod.rs` (`determine_codec`), `videolayerselector/mod.rs`, `videolayerselector/simulcast.rs` | H.264, H.265, VP9, AV1, dependency descriptor | VP8 and Opus; the codec type has no other value. No dependency descriptor selector or bytes, and no conversion from the VP9 and dependency descriptor selectors | The product sends VP8 and Opus | plan, 24 December 2026 |
| D-10 | `forwarder/translate.rs` (`rtx_disallowed_layers`), `rtpmunger/mod.rs` (`FilterRTX` is not ported) | While a track is short of bandwidth, refuses resends for layers above the current one, and for every layer while the target is below the current one (`forwarder.go:1856`) | Says for which layers Go would not answer, and refuses nothing; the transport answers resend requests itself | The transport library owns resend | plan, 24 December 2026 |
| D-11 | `rtpmunger/mod.rs` (`wire_sequence_number`) | First outgoing sequence number: an extended number equal to the incoming one; 16 bits go on the wire | The extended number as Go, and a second value without the multiple of 65,536 it had at the start, for the transport. A number from before that multiple gets its low 16 bits alone | The transport takes a 64-bit number and derives the SRTP roll-over count from it | plan, 24 December 2026 |
| D-12 | `streamallocator/streamallocator.rs` (`on_remb`) | Called once per down track for the same REMB and locks onto one SSRC (`streamallocator/streamallocator.go:390-470`). With that lock it also drops a REMB with no SSRC, and one locked to an SSRC of no video track | Called once per REMB of the connection; the lock is not ported, and there is no input for those two cases. A known difference in recorded cases: in 20 of 40 recorded cases of the profile `remb_sources` a REMB names only SSRCs of a removed video track, Go drops the report and the port takes it. Those cases are not committed; the test `a_remb_is_taken_while_one_video_track_is_left` (`streamallocator/state_tests.rs`) holds the port's side | The engine hands a REMB over once | plan, 24 December 2026 |
| D-13 | `ours/video_budget.rs` (`video_budget`) | Sound is outside the allocator's sum | Takes a constant reserve per subscribed sound track off the estimate before the allocator sees it, never below 0 | Sound first; the ported allocator is not changed for it | plan, 24 December 2026 |
| D-14 | `streamallocator/streamallocator.rs` (`process_observed`), `streamallocator/handlers.rs` (`before_prober_wake_up`) | Ping and prober due at one instant: Go picks at random | The ping first, then the prober; the prober runs once right after a handler that added a probe cluster | A result that changes from run to run cannot be tested | plan, 24 December 2026 |

Behaviour of the Go code is ported as it is, also where a reader may expect something else, so that the
recorded cases hold. Such places carry a comment with the Go line in the code. Changes to them come after
cutover, each in its own pull request.

## Smaller differences

The code describes these where they are. They follow from D-8 (no goroutine in the crate) or change no result
for the inputs the product has.

| # | Where | Go | Rust | Why | Agreed by, date |
|---|---|---|---|---|---|
| D-15 | `ccutils/prober.rs` (`Prober`) | The prober's goroutine ends when no cluster is left and is started again for the next cluster | One runner: a new cluster takes the place of the old wake-up | No goroutine in the crate; the recorded cases add clusters only where both give the same | plan, 24 December 2026 |
| D-16 | `streamtrackermanager.rs` (`start`) | Every start starts a reporter | A second start changes nothing | One reporter per manager is what a caller means | plan, 24 December 2026 |
| D-17 | `streamtrackermanager.rs` | `OnMaxPublishedLayerChanged` runs on a goroutine of its own (`streamtrackermanager.go:323`) | The call comes where the layer is added | No goroutine in the crate | plan, 24 December 2026 |
| D-18 | `streamtrackermanager.rs` | Mime types are normalised before they are compared | Compared without regard to ASCII case, which gives the same for the types Go knows | No table of mime types in the crate | plan, 24 December 2026 |
