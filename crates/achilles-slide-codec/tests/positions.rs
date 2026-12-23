#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Writing rule W5: what `between` returns, and how long the positions get under the worst habits.

use achilles_slide_codec::ids::is_position;
use achilles_slide_codec::positions::between;

/// A fixed stream of random numbers, so a length that a test reaches is the same on every run.
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
}

/// One position, checked against the three promises.
fn one(before: Option<&str>, after: Option<&str>, random: u64) -> String {
    let made = many(before, after, 1, random);
    made[0].clone()
}

fn many(before: Option<&str>, after: Option<&str>, n: usize, random: u64) -> Vec<String> {
    let made = between(before, after, n, random).expect("room");
    assert_eq!(made.len(), n);
    let mut last = before.map(str::to_owned);
    for position in &made {
        assert!(is_position(position), "{position}");
        assert!(!position.ends_with('0'), "{position}");
        if let Some(last) = &last {
            assert!(last.as_str() < position.as_str(), "{last} !< {position}");
        }
        last = Some(position.clone());
    }
    if let (Some(last), Some(after)) = (made.last(), after) {
        assert!(last.as_str() < after, "{last} !< {after}");
    }
    made
}

#[test]
fn a_position_lies_strictly_between_its_two() {
    let mut random = Random(1);
    let neighbours = [
        (None, None),
        (None, Some("1")),
        (None, Some("000001")),
        (Some("z"), None),
        (Some("zzzzz"), None),
        (Some("1"), Some("2")),
        (Some("1"), Some("11")),
        (Some("1"), Some("1000000001")),
        (Some("0z"), Some("1")),
        (Some("az"), Some("b1")),
        (Some("A"), Some("z")),
    ];
    for (before, after) in neighbours {
        for _ in 0..200 {
            for n in [1, 2, 61, 62, 100] {
                many(before, after, n, random.next());
            }
        }
    }
    for random in [0, 1, 999, 1_000, u64::MAX] {
        one(Some("1"), Some("2"), random);
        many(None, None, 3, random);
    }
}

#[test]
fn a_position_stays_within_1000_steps_at_an_open_end() {
    let value = |position: &str| {
        let digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
        (0..2).fold(0, |sum, index| {
            let digit = position
                .chars()
                .nth(index)
                .map_or(0, |c| digits.find(c).unwrap());
            sum * 62 + digit
        })
    };
    let mut random = Random(2);
    for _ in 0..1_000 {
        let after_v = one(Some("V"), None, random.next());
        assert!(after_v.len() <= 2, "{after_v}");
        assert!(
            (1..=1_000).contains(&(value(&after_v) - value("V"))),
            "{after_v}"
        );
        let before_v = one(None, Some("V"), random.next());
        assert!(before_v.len() <= 2, "{before_v}");
        assert!(
            (1..=1_000).contains(&(value("V") - value(&before_v))),
            "{before_v}"
        );
    }
}

#[test]
fn it_chooses_among_the_shortest_that_leave_1000_choices() {
    let mut random = Random(3);
    let mut seen = std::collections::BTreeSet::new();
    for _ in 0..4_000 {
        // 61 choices of two characters are too few, 3,843 of three are enough.
        let made = one(Some("A"), Some("B"), random.next());
        assert!(made.len() <= 3, "{made}");
        seen.insert(made);
    }
    assert!(seen.len() > 2_000, "{}", seen.len());
}

#[test]
fn several_new_things_are_spread_evenly() {
    let made = many(Some("A"), Some("B"), 30, 7);
    // One part of the gap: they share everything up to the slot.
    let shared = &made[0][..3];
    assert!(made.iter().all(|p| p.starts_with(shared)), "{made:?}");
    assert!(made.iter().all(|p| p.len() <= 4), "{made:?}");
}

fn longest(positions: &[String]) -> usize {
    positions.iter().map(String::len).max().unwrap()
}

#[test]
fn a_thousand_inserts_at_the_end_stay_short() {
    let mut random = Random(4);
    let mut all = vec![one(None, None, random.next())];
    for _ in 0..1_000 {
        let next = one(all.last().map(String::as_str), None, random.next());
        all.push(next);
    }
    let reached = longest(&all);
    println!("at the end: {reached}");
    assert!(reached <= 12, "{reached}");
}

#[test]
fn a_thousand_inserts_at_the_front_stay_short() {
    let mut random = Random(5);
    let mut first = one(None, None, random.next());
    let mut all = vec![first.clone()];
    for _ in 0..1_000 {
        first = one(None, Some(&first), random.next());
        all.push(first.clone());
    }
    let reached = longest(&all);
    println!("at the front: {reached}");
    assert!(reached <= 15, "{reached}");
}

#[test]
fn five_hundred_inserts_right_after_the_same_slide_stay_short() {
    let mut random = Random(6);
    let slide = one(None, None, random.next());
    let mut next = one(Some(&slide), None, random.next());
    let mut all = vec![slide.clone(), next.clone()];
    for _ in 0..500 {
        next = one(Some(&slide), Some(&next), random.next());
        all.push(next.clone());
    }
    let reached = longest(&all);
    println!("right after the same slide: {reached}");
    assert!(reached <= 117, "{reached}");
}

#[test]
fn five_hundred_inserts_right_before_the_same_slide_stay_short() {
    let mut random = Random(7);
    let slide = one(None, None, random.next());
    let mut previous = one(None, Some(&slide), random.next());
    let mut all = vec![slide.clone(), previous.clone()];
    for _ in 0..500 {
        previous = one(Some(&previous), Some(&slide), random.next());
        all.push(previous.clone());
    }
    let reached = longest(&all);
    println!("right before the same slide: {reached}");
    assert!(reached <= 129, "{reached}");
}

#[test]
fn two_batches_in_one_gap_seldom_interleave() {
    let mut random = Random(8);
    for (before, after) in [(Some("A"), Some("B")), (Some("V"), None), (None, None)] {
        let mut apart = 0;
        for _ in 0..1_000 {
            let left = many(before, after, 5, random.next());
            let right = many(before, after, 5, random.next());
            if left[4] < right[0] || right[4] < left[0] {
                apart += 1;
            }
        }
        println!("apart in {before:?} {after:?}: {apart}");
        assert!(apart >= 980, "{apart}");
    }
}

#[test]
fn equal_neighbours_and_a_full_gap_give_nothing() {
    assert_eq!(between(Some("V"), Some("V"), 1, 1), None);
    assert_eq!(between(Some("W"), Some("V"), 1, 1), None);
    let low = format!("{}1", "V".repeat(255));
    let high = format!("{}2", "V".repeat(255));
    assert_eq!(between(Some(&low), Some(&high), 1, 1), None);
    assert_eq!(between(Some(&"z".repeat(256)), None, 1, 1), None);
    let least = format!("{}1", "0".repeat(255));
    assert_eq!(between(None, Some(&least), 1, 1), None);
    // A neighbour that is no position gives nothing either.
    for wrong in ["", "a0", "0", "-", &"a".repeat(257)] {
        assert_eq!(between(Some(wrong), None, 1, 1), None, "{wrong}");
        assert_eq!(between(None, Some(wrong), 1, 1), None, "{wrong}");
    }
}

#[test]
fn a_tight_gap_still_gives_what_is_left() {
    let low = format!("{}1", "V".repeat(255));
    let high = format!("{}4", "V".repeat(255));
    for random in 0..20 {
        many(Some(&low), Some(&high), 1, random);
        many(Some(&low), Some(&high), 2, random);
    }
    assert_eq!(between(Some(&low), Some(&high), 3, 1), None);
    // Room for one slot at the longest length, none below it for a batch.
    let wide = format!("{}z", "V".repeat(255));
    many(Some(&low), Some(&wide), 40, 9);
}

#[test]
fn a_batch_of_none_is_empty_and_a_batch_past_every_list_is_nothing() {
    assert_eq!(between(None, None, 0, 1), Some(Vec::new()));
    // Nothing asked for needs no room, so the neighbours are not looked at.
    for (before, after) in [
        (Some("V"), Some("V")),
        (Some("W"), Some("V")),
        (Some("a0"), None),
        (None, Some("")),
    ] {
        assert_eq!(
            between(before, after, 0, 1),
            Some(Vec::new()),
            "{before:?} {after:?}"
        );
    }
    many(None, None, 20_000, 1);
    assert_eq!(between(None, None, 20_001, 1), None);
    assert_eq!(between(None, None, usize::MAX, 1), None);
}
