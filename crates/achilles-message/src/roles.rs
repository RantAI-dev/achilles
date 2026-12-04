//! Group roles on channel rosters: the role type, the eligibility rule and the decisions that need
//! no database. Queries live in `role_queries.rs`; the route rules live in `service/roles.rs` and
//! `service/removal.rs`.

use uuid::Uuid;

use crate::error::MessageError;

/// The role a roster row holds in a channel. A channel has at most one owner.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum GroupRole {
    Owner,
    Admin,
    Member,
}

impl GroupRole {
    /// Parses a stored role value (`owner`, `admin` or `member`).
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "owner" => Some(Self::Owner),
            "admin" => Some(Self::Admin),
            "member" => Some(Self::Member),
            _ => None,
        }
    }

    /// The stored and wire value of the role.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Admin => "admin",
            Self::Member => "member",
        }
    }

    /// Owners and admins may remove members.
    #[must_use]
    pub const fn can_remove_members(self) -> bool {
        matches!(self, Self::Owner | Self::Admin)
    }
}

/// One roster row with the inputs of the eligibility rule.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RosterEntry {
    pub user_id: Uuid,
    /// The org the roster row belongs to.
    pub org_id: Uuid,
    pub role: GroupRole,
    /// The row's org is the channel's org.
    pub is_internal: bool,
    /// The caller's org role in the row's org is `guest`.
    pub is_guest: bool,
    /// The row's org membership is not deactivated.
    pub org_active: bool,
    /// The account is `active`.
    pub user_active: bool,
}

impl RosterEntry {
    /// Whether the member may hold owner or admin: internal, not a guest, and active in its org
    /// and as an account.
    #[must_use]
    pub const fn is_eligible(&self) -> bool {
        self.is_internal && !self.is_guest && self.org_active && self.user_active
    }
}

/// Picks the next owner from `joined`, the roster in joined order. The first eligible admin wins,
/// otherwise the first eligible member of any role. `excluded`, the departing owner, is never
/// picked.
#[must_use]
pub fn pick_successor(joined: &[RosterEntry], excluded: Uuid) -> Option<&RosterEntry> {
    let mut first_member = None;
    for entry in joined
        .iter()
        .filter(|entry| entry.user_id != excluded && entry.is_eligible())
    {
        if entry.role == GroupRole::Admin {
            return Some(entry);
        }
        first_member.get_or_insert(entry);
    }
    first_member
}

/// Whether a member holding `actor` may remove a member holding `target`. Owners remove anyone;
/// admins remove members only; plain members remove no one.
#[must_use]
pub const fn may_remove(actor: GroupRole, target: GroupRole) -> bool {
    match actor {
        GroupRole::Owner => true,
        GroupRole::Admin => matches!(target, GroupRole::Member),
        GroupRole::Member => false,
    }
}

/// Parses the role a `PATCH` may assign: `admin` or `member`. Ownership moves only by transfer, so
/// `owner` is refused like any other value.
pub fn parse_assignable_role(raw: &str) -> Result<GroupRole, MessageError> {
    match raw {
        "admin" => Ok(GroupRole::Admin),
        "member" => Ok(GroupRole::Member),
        _ => Err(MessageError::field(
            "/role",
            "invalid",
            "Role must be admin or member.",
        )),
    }
}

/// Parses a user id from a request body field. A malformed or nil id is refused on `field`.
pub fn parse_user_id_field(field: &str, raw: &str) -> Result<Uuid, MessageError> {
    match Uuid::parse_str(raw) {
        Ok(id) if !id.is_nil() => Ok(id),
        _ => Err(MessageError::field(
            field,
            "invalid",
            "Must be a valid user id.",
        )),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    fn entry(role: GroupRole, eligible: bool) -> RosterEntry {
        RosterEntry {
            user_id: Uuid::now_v7(),
            org_id: Uuid::now_v7(),
            role,
            is_internal: eligible,
            is_guest: false,
            org_active: true,
            user_active: true,
        }
    }

    #[test]
    fn eligibility_needs_every_input() {
        let base = entry(GroupRole::Member, true);
        assert!(base.is_eligible());
        assert!(
            !RosterEntry {
                is_internal: false,
                ..base.clone()
            }
            .is_eligible()
        );
        assert!(
            !RosterEntry {
                is_guest: true,
                ..base.clone()
            }
            .is_eligible()
        );
        assert!(
            !RosterEntry {
                org_active: false,
                ..base.clone()
            }
            .is_eligible()
        );
        assert!(
            !RosterEntry {
                user_active: false,
                ..base
            }
            .is_eligible()
        );
    }

    #[test]
    fn successor_prefers_the_first_eligible_admin_in_joined_order() {
        let owner = entry(GroupRole::Owner, true);
        let early_member = entry(GroupRole::Member, true);
        let late_admin = entry(GroupRole::Admin, true);
        let joined = vec![owner.clone(), early_member.clone(), late_admin.clone()];
        let picked = pick_successor(&joined, owner.user_id).expect("an admin is eligible");
        assert_eq!(picked.user_id, late_admin.user_id);
    }

    #[test]
    fn successor_falls_back_to_the_first_eligible_member_and_skips_ineligible_rows() {
        let owner = entry(GroupRole::Owner, true);
        let guest = RosterEntry {
            is_guest: true,
            ..entry(GroupRole::Admin, true)
        };
        let sleeper = RosterEntry {
            user_active: false,
            ..entry(GroupRole::Member, true)
        };
        let first = entry(GroupRole::Member, true);
        let second = entry(GroupRole::Member, true);
        let joined = vec![owner.clone(), guest, sleeper, first.clone(), second];
        let picked = pick_successor(&joined, owner.user_id).expect("a member is eligible");
        assert_eq!(picked.user_id, first.user_id);
    }

    #[test]
    fn successor_is_none_when_nobody_is_eligible() {
        let owner = entry(GroupRole::Owner, true);
        let guest = RosterEntry {
            is_guest: true,
            ..entry(GroupRole::Member, true)
        };
        let joined = vec![owner.clone(), guest];
        assert!(pick_successor(&joined, owner.user_id).is_none());
    }

    #[test]
    fn removal_rules_follow_the_role_ladder() {
        assert!(may_remove(GroupRole::Owner, GroupRole::Admin));
        assert!(may_remove(GroupRole::Owner, GroupRole::Member));
        assert!(may_remove(GroupRole::Admin, GroupRole::Member));
        assert!(!may_remove(GroupRole::Admin, GroupRole::Admin));
        assert!(!may_remove(GroupRole::Admin, GroupRole::Owner));
        assert!(!may_remove(GroupRole::Member, GroupRole::Member));
        assert!(GroupRole::Admin.can_remove_members());
        assert!(!GroupRole::Member.can_remove_members());
    }

    #[test]
    fn only_admin_and_member_are_assignable() {
        assert_eq!(parse_assignable_role("admin").unwrap(), GroupRole::Admin);
        assert_eq!(parse_assignable_role("member").unwrap(), GroupRole::Member);
        assert!(parse_assignable_role("owner").is_err());
        assert!(parse_assignable_role("Admin").is_err());
        assert!(parse_assignable_role("").is_err());
    }

    #[test]
    fn user_id_fields_refuse_malformed_and_nil_ids() {
        let id = Uuid::now_v7();
        assert_eq!(parse_user_id_field("/userId", &id.to_string()).unwrap(), id);
        assert!(parse_user_id_field("/userId", "nope").is_err());
        assert!(parse_user_id_field("/userId", &Uuid::nil().to_string()).is_err());
    }

    #[test]
    fn stored_values_round_trip() {
        for role in [GroupRole::Owner, GroupRole::Admin, GroupRole::Member] {
            assert_eq!(GroupRole::parse(role.as_str()), Some(role));
        }
        assert_eq!(GroupRole::parse("guest"), None);
    }
}
