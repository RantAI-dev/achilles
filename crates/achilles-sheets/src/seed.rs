//! The first content of a sheet. An empty document takes the seed as it is and nothing else, and
//! no later update writes new blocks as client 1, so two clients that seed at once send the same
//! items.

use std::sync::OnceLock;

use achilles_crdt::{HandlerViolation, PlaceIndex, WireUpdate};

const SEED_CLIENT: u64 = 1;

pub(crate) fn check(
    empty: bool,
    index: &PlaceIndex,
    update: &WireUpdate,
) -> Result<(), HandlerViolation> {
    let allowed = if empty {
        (update.delete_set.is_empty() && update.iter_blocks().next().is_none())
            || seed() == Some(update)
    } else {
        update
            .end_clock(SEED_CLIENT)
            .is_none_or(|end| end <= index.known_clock(SEED_CLIENT))
    };
    if allowed {
        Ok(())
    } else {
        Err(HandlerViolation::Structural)
    }
}

fn seed() -> Option<&'static WireUpdate> {
    static DECODED: OnceLock<Option<WireUpdate>> = OnceLock::new();
    DECODED
        .get_or_init(|| WireUpdate::decode(crate::SEED).ok())
        .as_ref()
}
