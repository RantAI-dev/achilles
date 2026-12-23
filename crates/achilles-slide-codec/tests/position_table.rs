#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! W5: the positions the web writer must give for the same neighbours and random number.

mod shared;

use achilles_slide_codec::positions::between;
use shared::cases;

#[test]
fn every_case_of_the_shared_table() {
    for case in cases("slide-position-cases.json") {
        let name = case["name"].as_str().unwrap();
        let (before, after) = (case["before"].as_str(), case["after"].as_str());
        let count = case["n"].as_u64().unwrap() as usize;
        let random = case["random"].as_str().unwrap().parse().unwrap();
        let wanted: Option<Vec<&str>> = case["positions"]
            .as_array()
            .map(|all| all.iter().map(|one| one.as_str().unwrap()).collect());
        let found = between(before, after, count, random);
        let found = found
            .as_deref()
            .map(|all| all.iter().map(String::as_str).collect::<Vec<_>>());
        assert_eq!(found, wanted, "{name}");
        // What the table says is also in order between the neighbours.
        if let Some(wanted) = wanted {
            assert_eq!(wanted.len(), count, "{name}");
            let mut ordered: Vec<&str> = before.into_iter().collect();
            ordered.extend(wanted);
            ordered.extend(after);
            assert!(ordered.is_sorted_by(|one, next| one < next), "{name}");
        }
    }
}
