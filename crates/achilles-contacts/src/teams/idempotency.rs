//! Canonical request hashing for idempotent team creation. The roster is the
//! sorted, deduped lead-plus-members set, so member order and duplicates never
//! change the hash.

use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::appearance::Appearance;

/// Length-prefixed field writer so neighbouring fields cannot bleed into each other.
struct Canon {
    hasher: Sha256,
}

impl Canon {
    fn new() -> Self {
        Self {
            hasher: Sha256::new(),
        }
    }

    fn field(&mut self, bytes: &[u8]) {
        let len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        self.hasher.update(len.to_be_bytes());
        self.hasher.update(bytes);
    }

    fn str_field(&mut self, value: &str) {
        self.field(value.as_bytes());
    }

    fn finish(self) -> [u8; 32] {
        self.hasher.finalize().into()
    }
}

/// The SHA-256 of the canonical create request. `sorted_roster` must be sorted
/// ascending; callers pass the sorted `dedupe_roster` result.
#[must_use]
pub fn team_create_request_hash(
    handle: &str,
    name: &str,
    description: &str,
    lead_id: Uuid,
    sorted_roster: &[Uuid],
    auto_space: bool,
    appearance: &Appearance,
) -> [u8; 32] {
    let mut canon = Canon::new();
    canon.str_field("team_create");
    canon.field(&1_u64.to_be_bytes());
    canon.str_field(handle);
    canon.str_field(name);
    canon.str_field(description);
    canon.str_field(&lead_id.to_string());
    canon.field(&(sorted_roster.len() as u64).to_be_bytes());
    for id in sorted_roster {
        canon.str_field(&id.to_string());
    }
    canon.field(if auto_space { b"true" } else { b"false" });
    // Only a picked icon or colour joins the hash, so a key first used before they existed still replays.
    if *appearance != Appearance::default() {
        canon.str_field("icon");
        canon.str_field(appearance.icon().unwrap_or_default());
        canon.str_field("color");
        canon.str_field(appearance.color().unwrap_or_default());
    }
    canon.finish()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn roster_order_does_not_change_the_hash_and_fields_do() {
        let lead = Uuid::from_u128(1);
        let (m1, m2) = (Uuid::from_u128(2), Uuid::from_u128(3));
        let a = team_create_request_hash(
            "core",
            "Core",
            "",
            lead,
            &[lead, m1, m2],
            false,
            &Appearance::default(),
        );
        let b = team_create_request_hash(
            "core",
            "Core",
            "",
            lead,
            &[m2, lead, m1],
            false,
            &Appearance::default(),
        );
        assert_ne!(
            a, b,
            "callers sort before hashing; unsorted input must differ"
        );
        let sorted = team_create_request_hash(
            "core",
            "Core",
            "",
            lead,
            &[lead, m1, m2],
            false,
            &Appearance::default(),
        );
        assert_eq!(a, sorted);
        assert_ne!(
            a,
            team_create_request_hash(
                "core",
                "Core",
                "",
                lead,
                &[lead, m1, m2],
                true,
                &Appearance::default()
            )
        );
        assert_ne!(
            a,
            team_create_request_hash(
                "corex",
                "Core",
                "",
                lead,
                &[lead, m1, m2],
                false,
                &Appearance::default()
            )
        );
        let rocket = Appearance::parse(Some("rocket".to_owned()), None).unwrap();
        assert_ne!(
            a,
            team_create_request_hash("core", "Core", "", lead, &[lead, m1, m2], false, &rocket)
        );
    }
}
