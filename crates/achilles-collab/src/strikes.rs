//! The strikes of one user on one asset (W4-3 PR B, plan item 20). A frame that causes a 4400 or
//! a 4413 is a strike. Enough strikes inside the window refuse that user's joins to the asset for the ban. The
//! book belongs to the manager, so the strikes outlive the room that counted them.

use std::collections::{HashMap, VecDeque};
use std::time::Duration;

use tokio::time::Instant;
use uuid::Uuid;

/// The strike counts of every `(asset, user)` pair that has one in the window or a ban.
pub(crate) struct Strikes {
    limit: usize,
    window: Duration,
    ban: Duration,
    entries: HashMap<(Uuid, Uuid), Entry>,
}

#[derive(Default)]
struct Entry {
    /// The strikes still inside the window, oldest first.
    recent: VecDeque<Instant>,
    /// When the ban ends, if the user has reached the limit.
    banned_until: Option<Instant>,
}

impl Strikes {
    pub(crate) fn new(limit: u32, window: Duration, ban: Duration) -> Self {
        Self {
            limit: usize::try_from(limit).unwrap_or(usize::MAX),
            window,
            ban,
            entries: HashMap::new(),
        }
    }

    /// Records one strike. Reaching the limit inside the window bans the user from the asset for
    /// `ban` from this strike.
    pub(crate) fn record(&mut self, asset_id: Uuid, user_id: Uuid, now: Instant) {
        self.prune(now);
        let window = self.window;
        let limit = self.limit;
        let ban = self.ban;
        let entry = self.entries.entry((asset_id, user_id)).or_default();
        entry
            .recent
            .retain(|at| now.saturating_duration_since(*at) < window);
        entry.recent.push_back(now);
        if entry.recent.len() >= limit {
            entry.banned_until = Some(now + ban);
        }
    }

    /// The instant the user's ban on the asset ends, while it is still in force.
    pub(crate) fn banned_until(
        &self,
        asset_id: Uuid,
        user_id: Uuid,
        now: Instant,
    ) -> Option<Instant> {
        self.entries
            .get(&(asset_id, user_id))
            .and_then(|entry| entry.banned_until)
            .filter(|until| *until > now)
    }

    /// Drops the strikes that left the window and the bans that ended, so the book stays small.
    fn prune(&mut self, now: Instant) {
        let window = self.window;
        self.entries.retain(|_, entry| {
            entry
                .recent
                .retain(|at| now.saturating_duration_since(*at) < window);
            if entry.banned_until.is_some_and(|until| until <= now) {
                entry.banned_until = None;
            }
            !entry.recent.is_empty() || entry.banned_until.is_some()
        });
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    const MINUTE: Duration = Duration::from_secs(60);

    fn book() -> Strikes {
        Strikes::new(3, 5 * MINUTE, 5 * MINUTE)
    }

    #[tokio::test(start_paused = true)]
    async fn two_strikes_do_not_ban() {
        let mut strikes = book();
        let (asset, user) = (Uuid::now_v7(), Uuid::now_v7());
        let now = Instant::now();
        strikes.record(asset, user, now);
        strikes.record(asset, user, now);
        assert_eq!(strikes.banned_until(asset, user, now), None);
    }

    #[tokio::test(start_paused = true)]
    async fn the_third_strike_inside_the_window_bans_until_five_minutes_after_it() {
        let mut strikes = book();
        let (asset, user) = (Uuid::now_v7(), Uuid::now_v7());
        let start = Instant::now();
        strikes.record(asset, user, start);
        strikes.record(asset, user, start + MINUTE);
        let third = start + 2 * MINUTE;
        strikes.record(asset, user, third);
        assert_eq!(
            strikes.banned_until(asset, user, third),
            Some(third + 5 * MINUTE)
        );
        assert_eq!(
            strikes.banned_until(asset, user, third + 5 * MINUTE),
            None,
            "the ban is over at its end"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn strikes_older_than_the_window_do_not_add_up() {
        let mut strikes = book();
        let (asset, user) = (Uuid::now_v7(), Uuid::now_v7());
        let start = Instant::now();
        strikes.record(asset, user, start);
        strikes.record(asset, user, start);
        let late = start + 6 * MINUTE;
        strikes.record(asset, user, late);
        assert_eq!(strikes.banned_until(asset, user, late), None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_ban_is_per_asset_and_per_user() {
        let mut strikes = book();
        let (asset, other_asset) = (Uuid::now_v7(), Uuid::now_v7());
        let (user, other_user) = (Uuid::now_v7(), Uuid::now_v7());
        let now = Instant::now();
        for _ in 0..3 {
            strikes.record(asset, user, now);
        }
        assert!(strikes.banned_until(asset, user, now).is_some());
        assert_eq!(strikes.banned_until(other_asset, user, now), None);
        assert_eq!(strikes.banned_until(asset, other_user, now), None);
    }
}
