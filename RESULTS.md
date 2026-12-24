# Check results of the combined heads

## Head 1: origin/fix/sfu-parity-harness-build (24cd7a99b)

- clippy: pass
- debug: 59 unit tests, 6 integration tests, 0 failed
- release: 59 unit tests, 6 integration tests, 0 failed

```
parity vp8desc: 81 of 81 cases
parity vp8temporal: 31 of 31 cases
parity vp8munger: 55 of 55 cases
```

## Head 2: origin/fix/sfu-rtp-rewrite-check-build (4a631b388)

- clippy: pass
- debug: 182 unit tests, 8 integration tests, 0 failed
- release: 182 unit tests, 8 integration tests, 0 failed

```
parity rangemap: 22 of 22 cases
parity rtpmunger: 47 of 47 cases
parity vp8desc: 81 of 81 cases
parity vp8temporal: 31 of 31 cases
parity vp8munger: 55 of 55 cases
```

Red, one case file moved away (`rtpmunger/steady.jsonl`): 1 test of `parity_rtp` fails, `rtpmunger`
(`steady.jsonl: 1 cases expected, 0 found`); `rangemap` passes.

Red, `ACHILLES_SFU_CASES` set to an empty folder: all 5 parity tests fail: `rangemap`, `rtpmunger`,
`vp8desc`, `vp8temporal`, `vp8munger`.

Red, a second copy let through in `src/ours/temporal_dropper.rs`: 9 unit tests fail, 173 pass. All under
`ours::temporal_dropper::tests::`:

- `copies::a_copy_after_the_16_bit_wrap_is_dropped`
- `copies::a_copy_of_a_packet_from_before_the_start_is_dropped`
- `copies::a_copy_of_a_packet_that_came_in_order_is_dropped`
- `copies::a_copy_of_a_padding_only_packet_is_dropped`
- `copies::a_copy_of_a_dropped_packet_is_dropped`
- `copies::a_second_copy_of_a_late_packet_is_dropped`
- `copies::after_a_jump_past_the_window_an_old_number_is_dropped`
- `copies::the_last_number_inside_the_window_goes_out`
- `source::a_refused_switch_leaves_the_window_of_received_numbers`
