#![allow(clippy::arithmetic_side_effects, reason = "tests")]

use super::*;
use Received::{Copy, New, TooOld};

/// The answers of a new window to these numbers.
fn answers<const N: usize>(numbers: [u64; N]) -> [Received; N] {
    let mut window = ReceivedWindow::new();
    numbers.map(|number| window.receive(number))
}

/// A window that has received every number from `first` to `last`.
fn filled(first: u64, last: u64) -> ReceivedWindow {
    let mut window = ReceivedWindow::new();
    for number in first..=last {
        assert_eq!(window.receive(number), New);
    }
    window
}

#[test]
fn a_number_is_new_once() {
    assert_eq!(
        answers([100, 100, 101, 100, 103, 102, 102, 103]),
        [New, Copy, New, Copy, New, New, Copy, Copy]
    );
}

#[test]
fn a_late_number_may_be_older_than_the_first_one() {
    assert_eq!(
        answers([100, 98, 98, 99, 100, 101]),
        [New, New, Copy, New, Copy, New]
    );
    // below 0
    let max = u64::MAX;
    assert_eq!(
        answers([1, max, max, 0, max - 1021, max - 1022, 1, 2]),
        [New, New, Copy, New, New, TooOld, Copy, New]
    );
}

#[test]
fn a_16_bit_wrap_is_a_step_of_one() {
    assert_eq!(
        answers([65_534, 65_535, 65_537, 65_536, 65_535, 65_536, 65_537]),
        [New, New, New, New, Copy, Copy, Copy]
    );
}

#[test]
fn a_wrap_of_the_u64_is_a_step_of_one() {
    let max = u64::MAX;
    assert_eq!(
        answers([max - 1, max, 1, 0, max, 0, 1, max - 1]),
        [New, New, New, New, Copy, Copy, Copy, Copy]
    );
}

#[test]
fn a_step_of_half_the_range_goes_forward() {
    // bucket.go:157-160: only more than half the range is a step back
    let half = 1 << 63;
    assert_eq!(answers([100, 100 + half, 100]), [New, New, New]);
    assert_eq!(answers([100, 101 + half, 100]), [New, TooOld, Copy]);
}

#[test]
fn the_window_holds_1024_numbers() {
    // 1,023 behind the highest one is the last number inside
    assert_eq!(
        answers([5000, 3977, 3977, 3976, 3976]),
        [New, New, Copy, TooOld, TooOld]
    );
    // the same for numbers it has received
    let mut window = filled(3000, 5000);
    for number in 3977..=5000 {
        assert_eq!(window.receive(number), Copy);
    }
    assert_eq!(window.receive(3976), TooOld);
    assert_eq!(window.receive(3000), TooOld);
}

#[test]
fn a_number_jumped_over_is_new_though_an_older_one_had_its_place() {
    let mut window = filled(0, 1023);
    assert_eq!(window.receive(1030), New);
    for number in 1024..1030 {
        assert_eq!(window.receive(number), New);
        assert_eq!(window.receive(number), Copy);
    }
    assert_eq!(window.receive(1031), New);
    assert_eq!(window.receive(1031), Copy);
    assert_eq!(window.receive(8), Copy);
    assert_eq!(window.receive(7), TooOld);
}

#[test]
fn a_jump_forward_past_the_window_clears_it() {
    // the highest number before the jump is the last one inside
    let mut window = filled(0, 1023);
    assert_eq!(window.receive(1023 + 1023), New);
    assert_eq!(window.receive(1023), Copy);
    assert_eq!(window.receive(1022), TooOld);
    assert_eq!(window.receive(1024), New);

    for jump in [1024, 1025, 100_000, 1 << 40, HALF_RANGE - 1] {
        let mut window = filled(0, 1023);
        let far = 1023 + jump;
        assert_eq!(window.receive(far), New);
        assert_eq!(window.receive(1023), TooOld);
        for number in far - 1023..far {
            assert_eq!(window.receive(number), New);
        }
        assert_eq!(window.receive(far), Copy);
    }
}

#[test]
fn a_copy_and_a_too_old_number_change_nothing() {
    let mut window = filled(100, 2000);
    let before = window.debug_state();
    for (number, answer) in [(2000, Copy), (1500, Copy), (976, TooOld), (100, TooOld)] {
        assert_eq!(window.receive(number), answer);
        assert_eq!(window.debug_state(), before);
    }
    assert_eq!(before.highest, Some(2000));
}

#[test]
fn numbers_at_the_limits_do_not_panic() {
    let max = u64::MAX;
    let numbers = [0, 1, max / 2, max / 2 + 1, max / 2 + 2, max - 1, max];
    for first in numbers {
        for second in numbers {
            let mut window = ReceivedWindow::new();
            assert_eq!(window.receive(first), New);
            assert_eq!(window.receive(second) == Copy, first == second);
            assert_ne!(window.receive(second), New);
        }
    }
}

#[test]
fn the_answers_are_those_of_a_plain_list() {
    // the numbers come out of a fixed walk with small steps back and a few long jumps
    let mut window = ReceivedWindow::new();
    let mut seen: Vec<u64> = Vec::new();
    let mut highest = 65_000_u64;
    let mut walk = 1_u64;
    let mut counts = [0_u32; 3];
    for i in 0..20_000_u64 {
        walk = walk.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        let random = walk >> 40;
        let number = match i % 500 {
            0 => highest + 900 + random % 300,
            _ if random.is_multiple_of(2) => highest + 1 + random % 3,
            _ => highest - random % 1100,
        };
        let expected = if i > 0 && number + WINDOW <= highest {
            TooOld
        } else if seen.contains(&number) {
            Copy
        } else {
            New
        };
        assert_eq!(
            window.receive(number),
            expected,
            "step {i}, number {number}"
        );
        if expected == New {
            seen.push(number);
            highest = if i == 0 { number } else { highest.max(number) };
            seen.retain(|old| old + 2 * WINDOW > highest);
        }
        let [new, copy, too_old] = &mut counts;
        *match expected {
            New => new,
            Copy => copy,
            TooOld => too_old,
        } += 1;
    }
    assert!(counts.iter().all(|&count| count > 100), "{counts:?}");
}
