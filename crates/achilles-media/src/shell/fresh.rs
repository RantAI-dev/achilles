//! Fresh tokens for people who are in a meeting.
//!
//! The token a client joins with lives for a minute. To come back after a lost connection it
//! needs one that is still valid, so the server sends a fresh one after the join, on a timer
//! well before the last one expires, and when the engine says that rights or details changed.
//!
//! A fresh token says what the engine says about the person at that moment, and nothing else of
//! the token they joined with. Somebody who is gone from the engine gets none.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use achilles_media_token::{Grants, Key, LEEWAY_SECS, SignError, Validity, VideoGrant};
use crabkit_auth::ClaimGrants;
use crabkit_proto as pb;
use crabkit_proto::Message as _;
use tokio::sync::Notify;

use crate::{Current, HostEvent, decisions};

/// How long a fresh token is valid.
///
/// A client that lost its connection tries for about a minute, and the engine forgets it after
/// half of that. Five minutes cover a laptop that slept for a moment. LiveKit gives ten.
pub(crate) const LIFETIME: Duration = Duration::from_secs(5 * 60);

/// How often one is sent. Two that get lost in a row still leave the last one valid.
pub(crate) const INTERVAL: Duration = Duration::from_secs(100);

/// When the engine had no time to say what the token shall hold.
pub(crate) const RETRY: Duration = Duration::from_secs(5);

/// From when to when a fresh token is valid. `let_in` is the start of the token the person joined
/// with, and `longest` is how long a token may be good for at all.
///
/// It starts then and not now: a decision that counts for the one has to count for the other, and one
/// that was made before they were invited again counts for neither. Only a session that is nearly as
/// long as `longest` moves the start.
pub(crate) fn validity(let_in: i64, now: i64, lifetime: Duration, longest: Duration) -> Validity {
    let secs = |time: Duration| i64::try_from(time.as_secs()).unwrap_or(i64::MAX);
    let expires_at = now.saturating_add(secs(lifetime));
    let earliest = expires_at
        .saturating_add(LEEWAY_SECS)
        .saturating_sub(secs(longest));
    Validity {
        not_before: let_in.max(earliest),
        expires_at,
    }
}

/// A token for the person in `current`.
pub(crate) fn token(current: Current, key: &Key, validity: Validity) -> Result<String, SignError> {
    let mut now_may = ClaimGrants::default();
    decisions::apply(&current.info.permission.unwrap_or_default(), &mut now_may);
    let may = now_may.video.unwrap_or_default();
    let kind = pb::participant_info::Kind::try_from(current.info.kind).unwrap_or_default();
    let grants = Grants {
        identity: current.info.identity,
        name: current.info.name,
        metadata: current.info.metadata,
        kind: kind.as_str_name().to_ascii_lowercase(),
        attributes: current.info.attributes,
        video: Some(VideoGrant {
            room_join: true,
            room: current.room,
            can_publish: may.can_publish,
            can_subscribe: may.can_subscribe,
            can_publish_data: may.can_publish_data,
            can_publish_sources: may.can_publish_sources,
            can_update_own_metadata: may.can_update_own_metadata,
            can_subscribe_metrics: may.can_subscribe_metrics,
            hidden: may.hidden,
            recorder: may.recorder,
            agent: may.agent,
            ..Default::default()
        }),
        sha256: String::new(),
    };
    key.sign(grants, validity)
}

/// The message that carries a fresh token.
pub(crate) fn message(token: String) -> Vec<u8> {
    let message = Some(pb::signal_response::Message::RefreshToken(token));
    pb::SignalResponse { message }.encode_to_vec()
}

struct Listener {
    room: String,
    identity: String,
    changed: Arc<Notify>,
}

/// Tells the connections of a person that the engine reported a change.
#[derive(Default)]
pub(crate) struct Changes {
    /// Every open connection, by a number of its own. A change is rare and there are at most as
    /// many of them as connections, so looking through all is cheaper than a second index.
    listeners: Mutex<(u64, HashMap<u64, Listener>)>,
}

impl Changes {
    fn listeners(&self) -> MutexGuard<'_, (u64, HashMap<u64, Listener>)> {
        self.listeners
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Hears of the changes of one person until it is dropped.
    pub(crate) fn listen(self: &Arc<Self>, room: &str, identity: &str) -> Hearing {
        let changed = Arc::new(Notify::new());
        let mut listeners = self.listeners();
        let (next, open) = &mut *listeners;
        *next += 1;
        let listener = Listener {
            room: room.into(),
            identity: identity.into(),
            changed: changed.clone(),
        };
        open.insert(*next, listener);
        Hearing {
            id: *next,
            changed,
            changes: self.clone(),
        }
    }

    fn tell(&self, concerned: impl Fn(&Listener) -> bool) {
        let listeners = self.listeners();
        for listener in listeners.1.values().filter(|l| concerned(l)) {
            listener.changed.notify_one();
        }
    }

    pub(crate) fn len(&self) -> usize {
        self.listeners().1.len()
    }

    /// Tells the connections that a report of the engine is about.
    pub(crate) fn hear(&self, event: &HostEvent) {
        match event {
            HostEvent::ClaimsChanged { room, identity } => {
                self.tell(|l| l.room == *room && l.identity == *identity);
            }
            // The change may be among what is missing, so everybody gets a fresh token.
            HostEvent::Lost { .. } => self.tell(|_| true),
            HostEvent::Webhook(_) | HostEvent::RoomClosed { .. } => {}
        }
    }
}

pub(crate) struct Hearing {
    id: u64,
    changed: Arc<Notify>,
    changes: Arc<Changes>,
}

impl Hearing {
    /// Ends when there was a change since the last call.
    pub(crate) async fn change(&self) {
        self.changed.notified().await;
    }
}

impl Drop for Hearing {
    fn drop(&mut self) {
        self.changes.listeners().1.remove(&self.id);
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

    use achilles_media_token::Keys;

    use super::*;

    const NOW: i64 = 1_766_570_400;

    fn key() -> Key {
        Key::new("design-key", "a-test-secret-with-more-than-32-bytes").unwrap()
    }

    #[test]
    fn a_fresh_token_says_what_the_engine_says() {
        let current = Current {
            room: "design-review".into(),
            info: pb::ParticipantInfo {
                identity: "rina".into(),
                name: "Rina Hartono".into(),
                metadata: "{}".into(),
                kind: pb::participant_info::Kind::Egress as i32,
                attributes: [("role".to_owned(), "guest".to_owned())].into(),
                permission: Some(pb::ParticipantPermission {
                    can_subscribe: true,
                    can_publish: true,
                    can_publish_sources: vec![pb::TrackSource::Microphone as i32, 999],
                    hidden: true,
                    ..Default::default()
                }),
                ..Default::default()
            },
        };
        let hour = Duration::from_secs(3600);
        let validity = validity(NOW - 60, NOW, LIFETIME, hour);
        let token = token(current, &key(), validity).unwrap();
        let verified = Keys::from(key()).verify(&token, NOW + 299).unwrap();
        assert_eq!(verified.validity.not_before, NOW - 60);
        assert_eq!(verified.validity.expires_at, NOW + 300);
        let expected = Grants {
            identity: "rina".into(),
            name: "Rina Hartono".into(),
            metadata: "{}".into(),
            kind: "egress".into(),
            attributes: [("role".to_owned(), "guest".to_owned())].into(),
            video: Some(VideoGrant {
                room_join: true,
                room: "design-review".into(),
                can_publish: Some(true),
                can_subscribe: Some(true),
                can_publish_data: Some(false),
                can_publish_sources: vec!["microphone".into(), "unknown".into()],
                can_update_own_metadata: Some(false),
                can_subscribe_metrics: Some(false),
                hidden: true,
                ..Default::default()
            }),
            sha256: String::new(),
        };
        assert!(verified.grants == expected);
    }

    #[test]
    fn the_times_leave_room_for_two_lost_tokens() {
        assert!(INTERVAL * 3 <= LIFETIME);
    }

    #[tokio::test(start_paused = true)]
    async fn a_change_reaches_the_connections_of_that_person_only() {
        let changes = Arc::new(Changes::default());
        let rina = changes.listen("design-review", "rina");
        let again = changes.listen("design-review", "rina");
        let bayu = changes.listen("design-review", "bayu");
        let elsewhere = changes.listen("standup", "rina");
        changes.tell(|l| l.room == "design-review" && l.identity == "rina");
        let heard = async |hearing: &Hearing| {
            let wait = tokio::time::timeout(Duration::from_millis(10), hearing.change());
            wait.await.is_ok()
        };
        assert!(heard(&rina).await && heard(&again).await);
        assert!(!heard(&bayu).await && !heard(&elsewhere).await);
        assert!(!heard(&rina).await, "one change is heard once");
        drop((rina, again, bayu));
        assert_eq!(changes.len(), 1);
    }
}
