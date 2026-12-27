//! What was decided about people after their tokens were made.
//!
//! A token says what was true when it was signed, and nothing can call it back. So the engine
//! thread remembers for a while who was removed, which room was deleted and whose rights were
//! changed, and compares that with the age of the token at every join.
//!
//! The list lives in memory, bounded by age and by number.
//!
//! **The time of a decision.** A token starts at the time at which it was signed. A call of the
//! server API carries such a time too, because its token is signed for this one call. So the decision
//! has exactly the time of its call: it counts for every token signed up to then, seen here or not,
//! and for none signed later, however long the call takes or how often it comes. An earlier decision
//! of the same kind about the same subject keeps its time when that is the higher one.
//!
//! This holds while all who sign tokens and calls share one clock that does not step back, and as
//! long as this server runs. Rejected: to count for all tokens that people have joined with, because
//! a late call cannot be told from a clock that is ahead.
//!
//! **A call without a time.** Some decisions have no such call, or its token is good for so long that
//! its start does not say when the call was made. Such a decision falls when it arrives here, and our
//! clock can be behind the one that signs. So it has the higher of two times: that of our clock, and
//! the highest one in the tokens that the people it is about have joined with.

use std::collections::{HashMap, VecDeque};
use std::time::Duration;

use crabkit_auth::ClaimGrants;
use crabkit_proto as pb;

/// A person in a room, or with no identity the whole room.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Subject {
    room: String,
    identity: Option<String>,
}

/// When a decision is made, in seconds since 1970.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Made {
    /// By our own clock.
    pub(crate) now: i64,
    /// By the clock that signs: when the call was signed. `None` when no call asked for it, or one
    /// whose token does not say when it was made.
    pub(crate) called_at: Option<i64>,
}

/// The time up to which a decision counts for tokens, and its own number.
#[derive(Debug, Clone, Copy)]
struct Stamp {
    at: i64,
    number: u64,
}

/// The latest decisions about one subject.
#[derive(Default)]
struct Decided {
    removed: Option<Stamp>,
    rights: Option<(Stamp, pb::ParticipantPermission)>,
}

/// What a token is worth now.
#[derive(Debug, PartialEq)]
pub(crate) enum Standing {
    /// It grants what it says.
    AsSigned,
    /// It grants these rights instead of its own.
    Rights(pb::ParticipantPermission),
    /// It lets nobody in any more.
    Withdrawn,
}

/// How often the log may say that a list is full.
const TELL_EVERY_SECS: i64 = 60;

/// What a full list did not keep and the log does not say yet.
#[derive(Default)]
struct Untold {
    count: u64,
    told_at: Option<i64>,
}

impl Untold {
    /// The number to log now: at the first one, and then for all of a minute at once.
    fn due(&mut self, now: i64) -> Option<u64> {
        let told_now = |at: i64| (at..at.saturating_add(TELL_EVERY_SECS)).contains(&now);
        if self.count == 0 || self.told_at.is_some_and(told_now) {
            return None;
        }
        self.told_at = Some(now);
        Some(std::mem::take(&mut self.count))
    }
}

pub(crate) struct Decisions {
    decided: HashMap<Subject, Decided>,
    /// Every decision in the order it was made, to forget the oldest first. Their times can be
    /// out of order by as much as a call can be late, and then one waits here for the one in front.
    order: VecDeque<(Stamp, Subject)>,
    /// The highest time in the tokens of a person that lies ahead of our clock. Once our clock has
    /// passed it, every later decision by our clock is higher anyway. So an entry is kept only until
    /// then, which is as long as a token may be early.
    ahead: HashMap<Subject, i64>,
    /// The highest of the times that had no place in `ahead`, for everybody. It is forgotten like
    /// them. Rejected: forgetting the oldest entry, because a decision would then miss a token.
    ahead_of_others: Option<i64>,
    /// Decisions that went because there were too many, and times that had no place in `ahead`.
    forgotten: Untold,
    shared: Untold,
    last: u64,
    keep_secs: i64,
    max: usize,
}

impl Decisions {
    pub(crate) fn new(keep: Duration, max: usize) -> Self {
        Self {
            decided: HashMap::new(),
            order: VecDeque::new(),
            ahead: HashMap::new(),
            ahead_of_others: None,
            forgotten: Untold::default(),
            shared: Untold::default(),
            last: 0,
            keep_secs: i64::try_from(keep.as_secs()).unwrap_or(i64::MAX),
            max: max.max(1),
        }
    }

    /// Somebody joins with a token that was signed at `issued_at`.
    pub(crate) fn joins(&mut self, room: &str, identity: &str, issued_at: i64, now: i64) {
        self.forget_passed(now);
        if issued_at <= now {
            return;
        }
        let subject = Subject {
            room: room.into(),
            identity: Some(identity.into()),
        };
        if self.ahead.len() < self.max || self.ahead.contains_key(&subject) {
            let highest = self.ahead.entry(subject).or_insert(issued_at);
            *highest = issued_at.max(*highest);
        } else {
            self.ahead_of_others = self.ahead_of_others.max(Some(issued_at));
            self.shared.count += 1;
        }
        self.tell(now);
    }

    /// Says in the log that a list was full, without names and not once for each entry.
    fn tell(&mut self, now: i64) {
        if let Some(count) = self.forgotten.due(now) {
            tracing::warn!(
                count,
                "too many decisions about people, the oldest were forgotten"
            );
        }
        if let Some(count) = self.shared.due(now) {
            tracing::warn!(
                count,
                "too many tokens ahead of our clock, they share one time"
            );
        }
    }

    /// Forgets the times of tokens that our clock has passed, and none that is still ahead.
    fn forget_passed(&mut self, now: i64) {
        self.ahead.retain(|_, at| *at > now);
        self.ahead_of_others = self.ahead_of_others.filter(|at| *at > now);
    }

    pub(crate) fn person_removed(&mut self, room: &str, identity: &str, made: Made) {
        let (stamp, decided) = self.note(room, Some(identity), made, |about| about.removed);
        decided.removed = Some(stamp);
    }

    pub(crate) fn room_deleted(&mut self, room: &str, made: Made) {
        let (stamp, decided) = self.note(room, None, made, |about| about.removed);
        decided.removed = Some(stamp);
    }

    pub(crate) fn rights_changed(
        &mut self,
        room: &str,
        identity: &str,
        rights: pb::ParticipantPermission,
        made: Made,
    ) {
        let before = |about: &Decided| about.rights.as_ref().map(|(stamp, _)| *stamp);
        let (stamp, decided) = self.note(room, Some(identity), made, before);
        decided.rights = Some((stamp, rights));
    }

    /// What a token that was signed at `issued_at` is worth. Times are whole seconds, so a token
    /// signed in the second of a decision counts as older: the bearer can ask for another one.
    pub(crate) fn standing(&self, room: &str, identity: &str, issued_at: i64) -> Standing {
        let about = |identity: Option<&str>| {
            self.decided.get(&Subject {
                room: room.into(),
                identity: identity.map(Into::into),
            })
        };
        let withdrawn =
            |decided: &Decided| decided.removed.is_some_and(|stamp| issued_at <= stamp.at);
        let person = about(Some(identity));
        if about(None).is_some_and(withdrawn) || person.is_some_and(withdrawn) {
            return Standing::Withdrawn;
        }
        match person.and_then(|person| person.rights.as_ref()) {
            Some((stamp, rights)) if issued_at <= stamp.at => Standing::Rights(rights.clone()),
            _ => Standing::AsSigned,
        }
    }

    /// Gives a decision its time and its place in the order. `before` is the last one of the same
    /// kind about the same subject: a new one replaces it, so it counts for no fewer tokens.
    fn note(
        &mut self,
        room: &str,
        identity: Option<&str>,
        made: Made,
        before: impl Fn(&Decided) -> Option<Stamp>,
    ) -> (Stamp, &mut Decided) {
        self.forget_passed(made.now);
        let subject = Subject {
            room: room.into(),
            identity: identity.map(Into::into),
        };
        // For a room, everybody in it.
        let concerned = |who: &Subject| match identity {
            Some(_) => *who == subject,
            None => who.room == room,
        };
        let at = made.called_at.unwrap_or_else(|| {
            let ahead = self.ahead.iter().filter(|(who, _)| concerned(who));
            let ahead = ahead.map(|(_, at)| *at).chain(self.ahead_of_others);
            ahead.fold(made.now, i64::max)
        });
        let before = self.decided.get(&subject).and_then(before);
        let at = before.map_or(at, |stamp| at.max(stamp.at));
        self.last += 1;
        let stamp = Stamp {
            at,
            number: self.last,
        };
        self.order.push_back((stamp, subject.clone()));
        self.forget(made.now);
        self.tell(made.now);
        (stamp, self.decided.entry(subject).or_default())
    }

    /// `now` is our own clock. The age of a decision counts from its time, because that is up to
    /// when tokens were signed that it has to be compared with.
    fn forget(&mut self, now: i64) {
        while let Some((oldest, _)) = self.order.front() {
            // The one that is being made stays, however long ago it was called for.
            if oldest.number == self.last {
                break;
            }
            let old = oldest.at.saturating_add(self.keep_secs) < now;
            if !old && self.order.len() <= self.max {
                break;
            }
            let Some((oldest, subject)) = self.order.pop_front() else {
                break;
            };
            let Some(decided) = self.decided.get_mut(&subject) else {
                continue;
            };
            // A later decision about the same subject has its own place in the order.
            let later = |stamp: &Stamp| stamp.number > oldest.number;
            let had = (decided.removed.is_some(), decided.rights.is_some());
            decided.removed = decided.removed.filter(later);
            decided.rights = decided.rights.take().filter(|(stamp, _)| later(stamp));
            if !old && had != (decided.removed.is_some(), decided.rights.is_some()) {
                self.forgotten.count += 1;
            }
            if decided.removed.is_none() && decided.rights.is_none() {
                self.decided.remove(&subject);
            }
        }
    }

    #[cfg(test)]
    fn len(&self) -> (usize, usize) {
        (self.decided.len(), self.order.len())
    }
}

/// Puts `rights` in the place of what the token says.
pub(crate) fn apply(rights: &pb::ParticipantPermission, grants: &mut ClaimGrants) {
    let video = grants.video.get_or_insert_default();
    video.update_from_permission(rights);
    video.can_publish_sources = source_names(rights);
}

/// A number that names no source would mean another right in every place that reads the list.
pub(crate) fn names_known_sources(rights: Option<&pb::ParticipantPermission>) -> bool {
    let named = rights.map_or(&[][..], |rights| &rights.can_publish_sources);
    let known = |source: &i32| pb::TrackSource::try_from(*source).is_ok();
    named.iter().all(known)
}

/// The names of the sources that may be published, one for each number in the list. An empty list
/// means every source.
pub(crate) fn source_names(rights: &pb::ParticipantPermission) -> Vec<String> {
    let name = |source: &i32| {
        let source = pb::TrackSource::try_from(*source).unwrap_or(pb::TrackSource::Unknown);
        source.as_str_name().to_ascii_lowercase()
    };
    rights.can_publish_sources.iter().map(name).collect()
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

    use super::*;
    use crate::tests::log;

    const ROOM: &str = "design-review";
    const NOW: i64 = 1_766_570_400;

    fn decisions() -> Decisions {
        Decisions::new(Duration::from_secs(600), 100)
    }

    /// By our own clock alone.
    fn at(now: i64) -> Made {
        Made {
            now,
            called_at: None,
        }
    }

    /// Asked for with a call that was signed at `called_at`.
    fn called(now: i64, called_at: i64) -> Made {
        Made {
            now,
            called_at: Some(called_at),
        }
    }

    fn silent() -> pb::ParticipantPermission {
        pb::ParticipantPermission {
            can_subscribe: true,
            ..Default::default()
        }
    }

    #[test]
    fn a_removal_counts_for_older_tokens_of_that_person_only() {
        let mut decisions = decisions();
        decisions.person_removed(ROOM, "rina", at(NOW));
        let standing = |room, identity, at| decisions.standing(room, identity, at);
        assert_eq!(standing(ROOM, "rina", NOW - 60), Standing::Withdrawn);
        assert_eq!(standing(ROOM, "rina", NOW), Standing::Withdrawn);
        assert_eq!(standing(ROOM, "rina", NOW + 1), Standing::AsSigned);
        assert_eq!(standing(ROOM, "bayu", NOW - 60), Standing::AsSigned);
        assert_eq!(standing("standup", "rina", NOW - 60), Standing::AsSigned);
    }

    #[test]
    fn a_deleted_room_counts_for_everybody() {
        let mut decisions = decisions();
        decisions.room_deleted(ROOM, at(NOW));
        assert_eq!(decisions.standing(ROOM, "rina", NOW), Standing::Withdrawn);
        assert_eq!(
            decisions.standing(ROOM, "rina", NOW + 1),
            Standing::AsSigned
        );
    }

    #[test]
    fn changed_rights_replace_those_of_an_older_token() {
        let mut decisions = decisions();
        decisions.person_removed(ROOM, "rina", at(NOW));
        decisions.rights_changed(ROOM, "rina", silent(), at(NOW + 50));
        let standing = |at| decisions.standing(ROOM, "rina", at);
        assert_eq!(standing(NOW), Standing::Withdrawn);
        assert_eq!(standing(NOW + 1), Standing::Rights(silent()));
        assert_eq!(standing(NOW + 50), Standing::Rights(silent()));
        assert_eq!(standing(NOW + 51), Standing::AsSigned);
    }

    #[test]
    fn decisions_are_forgotten_when_no_token_is_that_old() {
        let mut decisions = decisions();
        decisions.person_removed(ROOM, "rina", at(NOW));
        decisions.rights_changed(ROOM, "rina", silent(), at(NOW + 300));
        decisions.person_removed(ROOM, "bayu", at(NOW + 600));
        assert_eq!(decisions.standing(ROOM, "rina", NOW), Standing::Withdrawn);
        // The removal is too old now, and the change of rights is not.
        decisions.person_removed(ROOM, "sari", at(NOW + 601));
        assert_eq!(
            decisions.standing(ROOM, "rina", NOW),
            Standing::Rights(silent())
        );
        decisions.person_removed(ROOM, "sari", at(NOW + 5000));
        assert_eq!(decisions.len(), (1, 1));
    }

    #[test]
    fn the_list_has_a_limit_and_the_oldest_goes_first() {
        let mut decisions = decisions();
        for number in 0..250 {
            decisions.person_removed(ROOM, &format!("guest-{number}"), at(NOW));
        }
        assert_eq!(decisions.len(), (100, 100));
        let standing = |identity| decisions.standing(ROOM, identity, NOW);
        assert_eq!(standing("guest-149"), Standing::AsSigned);
        assert_eq!(standing("guest-150"), Standing::Withdrawn);
        assert_eq!(standing("guest-249"), Standing::Withdrawn);
    }

    /// The API server is five seconds ahead here. Each kind of decision, with the token of the call.
    #[test]
    fn a_decision_counts_for_every_token_signed_before_the_call() {
        let mut decisions = decisions();
        decisions.person_removed(ROOM, "rina", called(NOW, NOW + 5));
        decisions.rights_changed(ROOM, "bayu", silent(), called(NOW, NOW + 5));
        decisions.room_deleted("standup", called(NOW, NOW + 5));
        for (at, removed, changed) in [
            (NOW + 5, Standing::Withdrawn, Standing::Rights(silent())),
            (NOW + 6, Standing::AsSigned, Standing::AsSigned),
        ] {
            assert_eq!(decisions.standing(ROOM, "rina", at), removed);
            assert_eq!(decisions.standing("standup", "sari", at), removed);
            assert_eq!(decisions.standing(ROOM, "bayu", at), changed);
        }
    }

    type Decide = fn(&mut Decisions, Made);

    /// The three kinds of a decision about Rina in `ROOM`, and how she stands after each.
    fn kinds() -> [(Decide, Standing); 3] {
        [
            (
                |decisions, made| decisions.person_removed(ROOM, "rina", made),
                Standing::Withdrawn,
            ),
            (
                |decisions, made| decisions.room_deleted(ROOM, made),
                Standing::Withdrawn,
            ),
            (
                |decisions, made| decisions.rights_changed(ROOM, "rina", silent(), made),
                Standing::Rights(silent()),
            ),
        ]
    }

    /// The call is signed at `NOW`. A token of the second after that is newer.
    #[test]
    fn a_decision_has_exactly_the_time_of_its_call() {
        for (decide, decided) in kinds() {
            // Our clock when the call arrives: as the other one, 10 s ahead or behind, or the call
            // took 5 s or 100 s.
            for now in [NOW, NOW + 10, NOW - 10, NOW + 5, NOW + 100] {
                let mut decisions = decisions();
                // The second time is the same call again.
                for now in [now, now + 30] {
                    decide(&mut decisions, called(now, NOW));
                    let standing = |at| decisions.standing(ROOM, "rina", at);
                    assert_eq!(standing(NOW), decided, "{now}");
                    assert_eq!(standing(NOW + 1), Standing::AsSigned, "{now}");
                }
            }
        }
    }

    /// The clock that signs is 9 s ahead of ours. Neither the tokens of the people concerned nor
    /// those of others raise the time of a call.
    #[test]
    fn a_late_call_does_not_count_for_a_token_signed_after_it() {
        for (decide, decided) in kinds() {
            for others in [false, true] {
                let (called_at, invited) = (NOW + 10, NOW + 34);
                let mut decisions = Decisions::new(Duration::from_secs(600), 1);
                if others {
                    decisions.joins("standup", "maya", invited, NOW + 25);
                }
                decisions.joins(ROOM, "rina", invited, NOW + 25);
                assert_eq!(decisions.ahead_of_others.is_some(), others);
                decide(&mut decisions, called(NOW + 26, called_at));
                let standing = |at| decisions.standing(ROOM, "rina", at);
                assert_eq!(standing(called_at), decided);
                assert_eq!(standing(called_at + 1), Standing::AsSigned);
                assert_eq!(standing(invited), Standing::AsSigned);
            }
        }
    }

    /// It is about our memory, so the time of the call plays no part in it.
    #[test]
    fn a_decision_is_forgotten_by_our_own_clock() {
        let mut decisions = decisions();
        decisions.person_removed(ROOM, "rina", called(NOW, NOW));
        decisions.person_removed(ROOM, "bayu", called(NOW + 601, NOW - 60));
        let standing = |identity, at| decisions.standing(ROOM, identity, at);
        assert_eq!(standing("rina", NOW), Standing::AsSigned);
        // The other one stays although its call is that old, and it goes with the next.
        assert_eq!(standing("bayu", NOW - 60), Standing::Withdrawn);
        decisions.person_removed(ROOM, "sari", at(NOW + 602));
        assert_eq!(decisions.len(), (1, 1));
    }

    #[test]
    fn a_full_list_is_logged_once_a_minute_without_names() {
        let (log, _guards) = log();
        let mut decisions = Decisions::new(Duration::from_secs(600), 2);
        let mut lines = |now: i64, people: std::ops::Range<i64>| {
            for number in people {
                decisions.person_removed(ROOM, &format!("guest-{number}"), at(now));
                decisions.joins("standup", &format!("guest-{number}"), now + 9, now);
            }
            log.take()
        };
        assert_eq!(lines(NOW, 0..2), "", "both fit");
        let first = lines(NOW, 2..10);
        assert_eq!(first.lines().count(), 2, "{first}");
        assert_eq!(first.matches("WARN").count(), 2, "{first}");
        assert_eq!(first.matches("count=1").count(), 2, "{first}");
        assert_eq!(lines(NOW + 59, 10..12), "");
        let later = lines(NOW + 60, 12..13);
        assert!(later.contains("count=10"), "7, 2 and this one: {later}");
        for private in ["guest", ROOM, "standup"] {
            assert!(!first.contains(private) && !later.contains(private));
        }
    }

    /// Nothing says when these were called for, and our clock is behind the one that signs.
    #[test]
    fn a_decision_counts_for_the_tokens_its_people_have_joined_with() {
        let mut decisions = decisions();
        decisions.joins(ROOM, "rina", NOW + 7, NOW);
        decisions.joins(ROOM, "rina", NOW + 4, NOW);
        decisions.joins(ROOM, "bayu", NOW + 9, NOW);
        decisions.joins("standup", "rina", NOW + 10, NOW);
        let standing = |decisions: &Decisions, identity, at| decisions.standing(ROOM, identity, at);

        decisions.rights_changed(ROOM, "rina", silent(), at(NOW));
        let rights = Standing::Rights(silent());
        assert_eq!(standing(&decisions, "rina", NOW + 7), rights);
        assert_eq!(standing(&decisions, "rina", NOW + 8), Standing::AsSigned);
        decisions.person_removed(ROOM, "rina", at(NOW));
        assert_eq!(standing(&decisions, "rina", NOW + 7), Standing::Withdrawn);
        assert_eq!(standing(&decisions, "rina", NOW + 8), Standing::AsSigned);
        // Anybody in the room, and nobody in another one.
        decisions.room_deleted(ROOM, at(NOW));
        assert_eq!(standing(&decisions, "sari", NOW + 9), Standing::Withdrawn);
        assert_eq!(standing(&decisions, "sari", NOW + 10), Standing::AsSigned);
    }

    #[test]
    fn the_time_of_a_token_is_kept_until_our_clock_has_passed_it() {
        let mut decisions = decisions();
        decisions.joins(ROOM, "sari", NOW, NOW);
        assert!(decisions.ahead.is_empty(), "our clock is not behind it");
        decisions.joins(ROOM, "rina", NOW + 5, NOW);
        decisions.joins(ROOM, "bayu", NOW + 5, NOW + 4);
        assert_eq!(decisions.ahead.len(), 2);
        decisions.joins(ROOM, "sari", NOW, NOW + 5);
        assert!(decisions.ahead.is_empty());
        decisions.person_removed(ROOM, "rina", at(NOW + 5));
        assert_eq!(
            decisions.standing(ROOM, "rina", NOW + 5),
            Standing::Withdrawn
        );
    }

    #[test]
    fn a_decision_forgets_the_times_our_clock_has_passed() {
        let mut decisions = Decisions::new(Duration::from_secs(600), 2);
        for (identity, ahead) in [("rina", 5), ("bayu", 9), ("sari", 5)] {
            decisions.joins(ROOM, identity, NOW + ahead, NOW);
        }
        assert_eq!(decisions.ahead_of_others, Some(NOW + 5));
        decisions.person_removed("standup", "maya", at(NOW + 4));
        assert_eq!(decisions.ahead.len(), 2, "both are still ahead");
        assert_eq!(decisions.ahead_of_others, Some(NOW + 5));
        decisions.person_removed("standup", "maya", at(NOW + 5));
        assert_eq!(decisions.ahead.len(), 1);
        assert_eq!(decisions.ahead_of_others, None);
        decisions.person_removed(ROOM, "bayu", at(NOW + 5));
        assert_eq!(
            decisions.standing(ROOM, "bayu", NOW + 9),
            Standing::Withdrawn
        );
    }

    /// The list holds two here, and four people join. What has no place in it counts for everybody.
    #[test]
    fn no_time_is_lost_when_there_are_too_many() {
        let mut decisions = Decisions::new(Duration::from_secs(600), 2);
        for (identity, ahead) in [("rina", 2), ("bayu", 3), ("sari", 8), ("maya", 6)] {
            decisions.joins(ROOM, identity, NOW + ahead, NOW);
        }
        // Somebody in the list stays there.
        decisions.joins(ROOM, "rina", NOW + 9, NOW);
        assert_eq!(decisions.ahead.len(), 2);
        assert_eq!(decisions.ahead_of_others, Some(NOW + 8));
        for (identity, highest) in [("rina", 9), ("bayu", 8), ("sari", 8), ("maya", 8)] {
            let mut decided = |kind: &str, now: i64| {
                match kind {
                    "removed" => decisions.person_removed(ROOM, identity, at(now)),
                    _ => decisions.rights_changed(ROOM, identity, silent(), at(now)),
                }
                [highest, highest + 1].map(|at| decisions.standing(ROOM, identity, NOW + at))
            };
            let rights = Standing::Rights(silent());
            assert_eq!(decided("changed", NOW), [rights, Standing::AsSigned]);
            assert_eq!(
                decided("removed", NOW),
                [Standing::Withdrawn, Standing::AsSigned]
            );
        }
        // Once our clock has passed it, it counts for nobody.
        decisions.person_removed("standup", "sari", at(NOW + 8));
        assert_eq!(
            decisions.standing("standup", "sari", NOW + 9),
            Standing::AsSigned
        );
        assert_eq!(decisions.ahead_of_others, None);
    }

    #[test]
    fn a_decision_replaces_an_earlier_one_for_all_its_tokens() {
        let mut decisions = decisions();
        decisions.rights_changed(ROOM, "rina", Default::default(), called(NOW, NOW + 8));
        decisions.rights_changed(ROOM, "rina", silent(), at(NOW + 1));
        decisions.person_removed(ROOM, "bayu", called(NOW, NOW + 8));
        decisions.person_removed(ROOM, "bayu", at(NOW + 1));
        let standing =
            |decisions: &Decisions, identity| decisions.standing(ROOM, identity, NOW + 8);
        let rights = Standing::Rights(silent());
        assert_eq!(standing(&decisions, "rina"), rights);
        assert_eq!(standing(&decisions, "bayu"), Standing::Withdrawn);
        // Also when the later one is a call with a time of its own.
        decisions.rights_changed(ROOM, "rina", silent(), called(NOW + 9, NOW + 2));
        decisions.person_removed(ROOM, "bayu", called(NOW + 9, NOW + 2));
        assert_eq!(standing(&decisions, "rina"), rights);
        assert_eq!(standing(&decisions, "bayu"), Standing::Withdrawn);
    }

    /// Their times are not in order here, and the list holds two.
    #[test]
    fn a_decision_ahead_of_our_clock_makes_no_other_one_forgotten_earlier() {
        let mut decisions = Decisions::new(Duration::from_secs(600), 2);
        decisions.person_removed(ROOM, "rina", at(NOW));
        decisions.person_removed(ROOM, "bayu", called(NOW + 600, NOW + 610));
        assert_eq!(decisions.standing(ROOM, "rina", NOW), Standing::Withdrawn);
        // The first is too old now. The second counts from its own time.
        decisions.person_removed(ROOM, "sari", at(NOW + 1210));
        let standing = |identity, at| decisions.standing(ROOM, identity, at);
        assert_eq!(standing("rina", NOW), Standing::AsSigned);
        assert_eq!(standing("bayu", NOW + 610), Standing::Withdrawn);
        assert_eq!(standing("sari", NOW + 1210), Standing::Withdrawn);
        // The later of two about one person stays when the list is full, also when both have one time.
        decisions.person_removed(ROOM, "sari", at(NOW + 1210));
        decisions.person_removed(ROOM, "bayu", at(NOW + 1210));
        assert_eq!(
            decisions.standing(ROOM, "sari", NOW + 1210),
            Standing::Withdrawn
        );
    }

    #[test]
    fn changed_rights_name_every_source_in_their_list() {
        let rights = pb::ParticipantPermission {
            can_publish: true,
            can_publish_sources: vec![999],
            ..Default::default()
        };
        let mut grants = ClaimGrants::default();
        apply(&rights, &mut grants);
        let video = grants.video.expect("rights");
        assert_eq!(video.can_publish_sources, ["unknown"]);
        assert!(!video.can_publish_source(pb::TrackSource::Camera));
        assert_eq!(video.can_subscribe, Some(false));
    }
}
