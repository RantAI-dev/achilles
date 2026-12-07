//! Single source of truth for event visibility and projection decisions.

use achilles_contacts::Caller;
use uuid::Uuid;

/// Access level a caller has on one calendar event.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EventAccess {
    /// Caller may see the full event.
    Full,
    /// Caller may not see the event directly (only busy/room projections where applicable).
    None,
}

/// Decides whether `caller` has `Full` access to an event.
///
/// Full access applies when:
/// - `caller` is the organizer or an attendee; or
/// - `caller` is not a guest and `layer == "rooms"`; or
/// - `caller` is not a guest, `layer == "team"`, `visibility == "default"`, and `caller` belongs
///   to the event's team.
#[must_use]
pub fn event_access(
    caller: &Caller,
    organizer_id: Uuid,
    is_attendee: bool,
    layer: &str,
    visibility: &str,
    caller_in_team: bool,
) -> EventAccess {
    if caller.user_id == organizer_id || is_attendee {
        return EventAccess::Full;
    }
    if caller.is_guest() {
        return EventAccess::None;
    }
    if layer == "rooms" {
        return EventAccess::Full;
    }
    if layer == "team" && visibility == "default" && caller_in_team {
        return EventAccess::Full;
    }
    EventAccess::None
}

/// Decides whether `eventId` and `title` are visible on a `/v1/calendar/rooms/timeline` row.
/// Non-attendees only see room, time and booker on personal and team events.
#[must_use]
pub fn timeline_shows_event_details(
    caller_id: Uuid,
    organizer_id: Uuid,
    is_attendee: bool,
    layer: &str,
) -> bool {
    caller_id == organizer_id || is_attendee || layer == "rooms"
}

/// Decides whether `caller` gets the busy projection for `owner_id` (free/busy and availability).
#[must_use]
pub fn can_see_busy_projection(
    caller: &Caller,
    owner_id: Uuid,
    owner_active: bool,
    shares_team: bool,
) -> bool {
    if caller.is_guest() || !owner_active {
        return false;
    }
    caller.user_id == owner_id || shares_team
}

#[cfg(test)]
mod tests {
    use achilles_auth::OrgRole;

    use super::*;

    fn caller(role: OrgRole) -> Caller {
        Caller {
            user_id: Uuid::now_v7(),
            org_id: Uuid::now_v7(),
            role,
            request_id: None,
        }
    }

    #[test]
    fn guest_gets_full_only_when_organizer_or_attendee() {
        let g = caller(OrgRole::Guest);
        let other = Uuid::now_v7();
        assert_eq!(
            event_access(&g, g.user_id, false, "personal", "private", false),
            EventAccess::Full
        );
        assert_eq!(
            event_access(&g, other, true, "personal", "private", false),
            EventAccess::Full
        );
        assert_eq!(
            event_access(&g, other, false, "rooms", "default", false),
            EventAccess::None
        );
        assert_eq!(
            event_access(&g, other, false, "team", "default", true),
            EventAccess::None
        );
    }

    #[test]
    fn timeline_hides_personal_and_team_details_from_non_attendees() {
        let viewer = Uuid::now_v7();
        let organizer = Uuid::now_v7();
        assert!(!timeline_shows_event_details(
            viewer, organizer, false, "personal"
        ));
        assert!(!timeline_shows_event_details(
            viewer, organizer, false, "team"
        ));
        assert!(timeline_shows_event_details(
            viewer, organizer, true, "team"
        ));
        assert!(timeline_shows_event_details(
            viewer, organizer, false, "rooms"
        ));
        assert!(timeline_shows_event_details(
            organizer, organizer, false, "personal"
        ));
    }

    #[test]
    fn busy_projection_requires_active_target_and_self_or_shared_team() {
        let member = caller(OrgRole::Member);
        let guest = caller(OrgRole::Guest);
        let other = Uuid::now_v7();
        assert!(can_see_busy_projection(
            &member,
            member.user_id,
            true,
            false
        ));
        assert!(can_see_busy_projection(&member, other, true, true));
        assert!(!can_see_busy_projection(&member, other, true, false));
        assert!(!can_see_busy_projection(&member, other, false, true));
        assert!(!can_see_busy_projection(&guest, guest.user_id, true, true));
    }
}
