//! What was decided about people after their tokens were made.
//!
//! A token says what was true when it was signed, and nothing can call it back. So the engine
//! thread remembers for a while who was removed, which room was deleted and whose rights were
//! changed, and compares that with the age of the token at every join.
//!
//! The list lives in memory, bounded by age and by number.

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

/// The latest decisions about one subject, with their time in seconds since 1970.
#[derive(Default)]
struct Decided {
    removed: Option<i64>,
    rights: Option<(i64, pb::ParticipantPermission)>,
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

pub(crate) struct Decisions {
    decided: HashMap<Subject, Decided>,
    /// Every decision in the order it was made, to forget the oldest first.
    order: VecDeque<(i64, Subject)>,
    keep_secs: i64,
    max: usize,
}

impl Decisions {
    pub(crate) fn new(keep: Duration, max: usize) -> Self {
        Self {
            decided: HashMap::new(),
            order: VecDeque::new(),
            keep_secs: i64::try_from(keep.as_secs()).unwrap_or(i64::MAX),
            max: max.max(1),
        }
    }

    pub(crate) fn person_removed(&mut self, room: &str, identity: &str, now: i64) {
        self.note(room, Some(identity), now).removed = Some(now);
    }

    pub(crate) fn room_deleted(&mut self, room: &str, now: i64) {
        self.note(room, None, now).removed = Some(now);
    }

    pub(crate) fn rights_changed(
        &mut self,
        room: &str,
        identity: &str,
        rights: pb::ParticipantPermission,
        now: i64,
    ) {
        self.note(room, Some(identity), now).rights = Some((now, rights));
    }

    /// What a token that was signed at `issued_at` is worth. Times are whole seconds, so a token
    /// signed in the second of a decision counts as older: the bearer can ask for another one.
    ///
    /// `issued_at` comes from the clock of the API server and the time of a decision from the
    /// clock of this one, so the two have to be in step.
    pub(crate) fn standing(&self, room: &str, identity: &str, issued_at: i64) -> Standing {
        let about = |identity: Option<&str>| {
            self.decided.get(&Subject {
                room: room.into(),
                identity: identity.map(Into::into),
            })
        };
        let withdrawn = |decided: &Decided| decided.removed.is_some_and(|at| issued_at <= at);
        let person = about(Some(identity));
        if about(None).is_some_and(withdrawn) || person.is_some_and(withdrawn) {
            return Standing::Withdrawn;
        }
        match person.and_then(|person| person.rights.as_ref()) {
            Some((at, rights)) if issued_at <= *at => Standing::Rights(rights.clone()),
            _ => Standing::AsSigned,
        }
    }

    fn note(&mut self, room: &str, identity: Option<&str>, now: i64) -> &mut Decided {
        let subject = Subject {
            room: room.into(),
            identity: identity.map(Into::into),
        };
        self.order.push_back((now, subject.clone()));
        self.forget(now);
        self.decided.entry(subject).or_default()
    }

    fn forget(&mut self, now: i64) {
        while let Some((at, _)) = self.order.front() {
            let old = at.saturating_add(self.keep_secs) < now;
            if !old && self.order.len() <= self.max {
                break;
            }
            let Some((at, subject)) = self.order.pop_front() else {
                break;
            };
            let Some(decided) = self.decided.get_mut(&subject) else {
                continue;
            };
            // A later decision about the same subject has its own place in the order.
            decided.removed = decided.removed.filter(|removed| *removed > at);
            decided.rights = decided.rights.take().filter(|(changed, _)| *changed > at);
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

    const ROOM: &str = "design-review";
    const NOW: i64 = 1_766_570_400;

    fn decisions() -> Decisions {
        Decisions::new(Duration::from_secs(600), 100)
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
        decisions.person_removed(ROOM, "rina", NOW);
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
        decisions.room_deleted(ROOM, NOW);
        assert_eq!(decisions.standing(ROOM, "rina", NOW), Standing::Withdrawn);
        assert_eq!(
            decisions.standing(ROOM, "rina", NOW + 1),
            Standing::AsSigned
        );
    }

    #[test]
    fn changed_rights_replace_those_of_an_older_token() {
        let mut decisions = decisions();
        decisions.person_removed(ROOM, "rina", NOW);
        decisions.rights_changed(ROOM, "rina", silent(), NOW + 50);
        let standing = |at| decisions.standing(ROOM, "rina", at);
        assert_eq!(standing(NOW), Standing::Withdrawn);
        assert_eq!(standing(NOW + 1), Standing::Rights(silent()));
        assert_eq!(standing(NOW + 50), Standing::Rights(silent()));
        assert_eq!(standing(NOW + 51), Standing::AsSigned);
    }

    #[test]
    fn decisions_are_forgotten_when_no_token_is_that_old() {
        let mut decisions = decisions();
        decisions.person_removed(ROOM, "rina", NOW);
        decisions.rights_changed(ROOM, "rina", silent(), NOW + 300);
        decisions.person_removed(ROOM, "bayu", NOW + 600);
        assert_eq!(decisions.standing(ROOM, "rina", NOW), Standing::Withdrawn);
        // The removal is too old now, and the change of rights is not.
        decisions.person_removed(ROOM, "sari", NOW + 601);
        assert_eq!(
            decisions.standing(ROOM, "rina", NOW),
            Standing::Rights(silent())
        );
        decisions.person_removed(ROOM, "sari", NOW + 5000);
        assert_eq!(decisions.len(), (1, 1));
    }

    #[test]
    fn the_list_has_a_limit_and_the_oldest_goes_first() {
        let mut decisions = decisions();
        for number in 0..250 {
            decisions.person_removed(ROOM, &format!("guest-{number}"), NOW);
        }
        assert_eq!(decisions.len(), (100, 100));
        let standing = |identity| decisions.standing(ROOM, identity, NOW);
        assert_eq!(standing("guest-149"), Standing::AsSigned);
        assert_eq!(standing("guest-150"), Standing::Withdrawn);
        assert_eq!(standing("guest-249"), Standing::Withdrawn);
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
