//! The joins of the new blocks at the end of the apply. yrs takes a run of blocks that can join
//! out of its client's list in one step, past the blocks behind it, and copies the run again with
//! each block joined. A new block that is deleted in the same apply is joined one at a time.

use std::collections::HashMap;

use super::{Count, New, UpdateTooCostly};
use crate::wire::{Wid, WireContent};

/// Whether yrs may join two contents of these kinds.
fn alike(left: Option<&WireContent>, right: Option<&WireContent>) -> bool {
    matches!(
        (left, right),
        (Some(WireContent::Any(_)), Some(WireContent::Any(_)))
            | (Some(WireContent::Text(_)), Some(WireContent::Text(_)))
            | (Some(WireContent::Deleted), Some(WireContent::Deleted))
    )
}

fn content<'a>(new: &New<'a>) -> Option<&'a WireContent> {
    new.block.item().map(|item| &item.content)
}

impl<F: Fn(Wid) -> u64> Count<'_, F> {
    pub(super) fn joins(&mut self, new: &[New<'_>]) -> Result<(), UpdateTooCostly> {
        let mut clients: HashMap<u64, Vec<&New<'_>>> = HashMap::new();
        for new in new {
            clients.entry(new.block.id.client).or_default().push(new);
        }
        for blocks in clients.into_values() {
            let after = |at: usize| (blocks.len() - at - 1) as u64;
            // How many blocks of the run are left of the one looked at.
            let mut run = 0_u64;
            let mut alone = false;
            for (at, new) in blocks.iter().enumerate() {
                let before = at.checked_sub(1).and_then(|before| blocks.get(before));
                let joins = match before {
                    Some(before) if before.block.end_clock() == new.start => {
                        self.joins_new(before, new)
                    }
                    _ => self.joins_stored(new),
                };
                if joins {
                    run += 1;
                    // Each block of the run is copied again for each one joined before it.
                    match content(new) {
                        Some(WireContent::Any(_)) => {
                            let items = u64::from(new.block.end_clock() - new.start);
                            self.spend(items.saturating_mul(run), 0)?;
                        }
                        Some(WireContent::Text(text)) => {
                            self.spend_chars((text.len() as u64).saturating_mul(run))?;
                        }
                        _ => {}
                    }
                    if new.deleted {
                        alone = true;
                        self.spend(0, after(at))?;
                    }
                } else {
                    if run > 0 && !alone {
                        self.spend(0, after(at.saturating_sub(1)))?;
                    }
                    (run, alone) = (0, false);
                }
            }
        }
        Ok(())
    }

    /// Whether yrs may join `new` to the new block before it. Collected blocks join whatever
    /// they hold.
    fn joins_new(&self, before: &New<'_>, new: &New<'_>) -> bool {
        if before.collected || new.collected {
            return before.collected && new.collected;
        }
        let right = |new: &New<'_>| new.block.item().and_then(|item| item.right_origin);
        let last = new.start.checked_sub(1);
        new.origin == last.map(|clock| Wid::new(new.block.id.client, clock))
            && right(before) == right(new)
            && before.place == new.place
            && before.deleted_last == new.deleted
            && (new.deleted || alike(content(before), content(new)))
    }

    /// Whether yrs may join `new` to the stored block before it. What that block holds is not
    /// known, so content that can join at all is taken to.
    fn joins_stored(&self, new: &New<'_>) -> bool {
        let client = new.block.id.client;
        let Some(last) = new.start.checked_sub(1) else {
            return false;
        };
        if last >= self.end(client) {
            return false;
        }
        let gone = self
            .client(client)
            .is_some_and(|held| held.wholly_deleted(last, new.start));
        let place = self
            .places
            .nominal_at(Wid::new(client, last))
            .and_then(|nominal| self.blocks.place_key(&nominal));
        if new.collected {
            return gone;
        }
        new.origin == Some(Wid::new(client, last))
            && place == new.place
            && (new.deleted || !gone && alike(content(new), content(new)))
    }
}
