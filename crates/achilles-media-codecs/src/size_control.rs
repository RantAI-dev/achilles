//! One quality rule for a whole file, whatever the order in which its groups finish.

use std::collections::BTreeSet;

use crate::video::{EncodeError, VideoSettings};

/// The quality of one group. For VP8 it is the rate that the encoder holds inside the group.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GroupQuality {
    pub(crate) bits_per_second: u32,
}

impl GroupQuality {
    /// The target rate of the settings.
    pub fn initial(settings: &VideoSettings) -> Self {
        Self {
            bits_per_second: settings.target_bits_per_second,
        }
    }
}

/// What a group cost. The caller only passes it on to [`SizeControl::report`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GroupCost {
    // Enough for VP8: its encoder holds the rate by itself, so the bytes change nothing.
    pub(crate) quality: GroupQuality,
}

/// Decides the quality of group `k` from the costs of the groups up to `k - LAG`, so the result does
/// not depend on how many threads run. For VP8 every group gets the same target.
///
/// Groups are numbered from 0 without a hole, and each is reported or abandoned once.
#[derive(Debug, Clone)]
pub struct SizeControl {
    quality: GroupQuality,
    /// Every group below this one is reported.
    reported_below: usize,
    /// Reported groups above the first one that is missing.
    reported_after: BTreeSet<usize>,
    abandoned: bool,
}

impl SizeControl {
    /// So many groups can be in work at once.
    pub const LAG: usize = 4;

    pub fn new(settings: &VideoSettings) -> Result<Self, EncodeError> {
        settings.check()?;
        Ok(Self {
            quality: GroupQuality::initial(settings),
            reported_below: 0,
            reported_after: BTreeSet::new(),
            abandoned: false,
        })
    }

    /// `Ok(None)` while a cost it needs is not reported. `Err(Failed)` once any group is abandoned,
    /// so that no thread waits for it.
    pub fn quality_for(&self, group: usize) -> Result<Option<GroupQuality>, EncodeError> {
        if self.abandoned {
            return Err(EncodeError::Failed);
        }
        let known = group < self.reported_below.saturating_add(Self::LAG);
        Ok(known.then_some(self.quality))
    }

    /// In any order. `Err(Settings)` for a cost from other settings, `Err(Failed)` for a group that
    /// was reported before.
    pub fn report(&mut self, group: usize, cost: GroupCost) -> Result<(), EncodeError> {
        if cost.quality != self.quality {
            return Err(EncodeError::Settings);
        }
        if group < self.reported_below || !self.reported_after.insert(group) {
            return Err(EncodeError::Failed);
        }
        while self.reported_after.remove(&self.reported_below) {
            self.reported_below += 1;
        }
        Ok(())
    }

    /// The group will never be reported: `encode_group` failed, or its thread died.
    pub fn abandon(&mut self, _group: usize) {
        self.abandoned = true;
    }
}
