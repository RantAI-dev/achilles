//! One shared lookup of a person's membership in one org, so every module answers "is this person
//! a member, in which role and state" the same way.

use achilles_auth::OrgRole;
use uuid::Uuid;

use crate::error::ContactsError;

/// The state of a membership as the API shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MembershipStatus {
    /// The user has not accepted their invite yet.
    Invited,
    /// `users.status = 'active'` and `deactivated_at IS NULL`.
    Active,
    /// `org_members.deactivated_at` is set, whatever the user's own status.
    Deactivated,
}

impl MembershipStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Invited => "invited",
            Self::Active => "active",
            Self::Deactivated => "deactivated",
        }
    }
}

/// One `org_members` row joined with its user.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Membership {
    pub org_id: Uuid,
    pub user_id: Uuid,
    pub role: OrgRole,
    pub status: MembershipStatus,
    pub manager_id: Option<Uuid>,
}

impl Membership {
    /// Invited or active, not deactivated, not a guest: may lead or join a team.
    #[must_use]
    pub fn can_join_team(&self) -> bool {
        self.role != OrgRole::Guest && self.status != MembershipStatus::Deactivated
    }

    /// Active and not a guest: may be someone's manager.
    #[must_use]
    pub fn can_manage_people(&self) -> bool {
        self.role != OrgRole::Guest && self.status == MembershipStatus::Active
    }
}

/// The SQL that [`find`] and [`find_for_update`] share; a macro so both stay literal strings.
macro_rules! select_membership {
    () => {
        "SELECT om.org_id, om.user_id, om.role, u.status, \
         om.deactivated_at IS NOT NULL, om.manager_id \
         FROM org_members om JOIN users u ON u.id = om.user_id \
         WHERE om.org_id = $1 AND om.user_id = $2"
    };
}

type Row = (Uuid, Uuid, String, String, bool, Option<Uuid>);

/// The membership of `user_id` in `org_id`, or `None`.
pub async fn find<'e, E>(
    executor: E,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<Option<Membership>, ContactsError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let row = sqlx::query_as::<_, Row>(select_membership!())
        .bind(org_id)
        .bind(user_id)
        .fetch_optional(executor)
        .await?;
    Ok(row.and_then(from_row))
}

/// Returns `true` when `user_id` holds an active or invited non-guest membership in `org_id`.
pub(crate) async fn is_eligible<'e, E>(
    executor: E,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<bool, ContactsError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    Ok(find(executor, org_id, user_id)
        .await?
        .is_some_and(|membership| membership.can_join_team()))
}

/// The same lookup with the `org_members` row locked until the transaction ends. `NO KEY UPDATE`,
/// not `UPDATE`: inserting a row that references this membership takes a key-share lock on it, and
/// a full `FOR UPDATE` would block that insert and deadlock two crossing contact requests.
pub async fn find_for_update(
    conn: &mut sqlx::PgConnection,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<Option<Membership>, ContactsError> {
    let row = sqlx::query_as::<_, Row>(concat!(select_membership!(), " FOR NO KEY UPDATE OF om"))
        .bind(org_id)
        .bind(user_id)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(row.and_then(from_row))
}

fn from_row(
    (org_id, user_id, role, user_status, deactivated, manager_id): Row,
) -> Option<Membership> {
    // The CHECK constraints make an unknown role unreachable; such a row is treated as absent.
    let role = role.parse::<OrgRole>().ok()?;
    let status = if deactivated {
        MembershipStatus::Deactivated
    } else if user_status == "active" {
        MembershipStatus::Active
    } else if user_status == "invited" {
        MembershipStatus::Invited
    } else {
        // users.status = 'deactivated' is never set by W1-4, but it blocks sign-in all the same.
        MembershipStatus::Deactivated
    };
    Some(Membership {
        org_id,
        user_id,
        role,
        status,
        manager_id,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    fn row(role: &str, user_status: &str, deactivated: bool) -> Option<Membership> {
        from_row((
            Uuid::now_v7(),
            Uuid::now_v7(),
            role.to_owned(),
            user_status.to_owned(),
            deactivated,
            None,
        ))
    }

    #[test]
    fn status_prefers_deactivation_over_the_user_state() {
        assert_eq!(
            row("member", "active", false).unwrap().status,
            MembershipStatus::Active
        );
        assert_eq!(
            row("member", "invited", false).unwrap().status,
            MembershipStatus::Invited
        );
        assert_eq!(
            row("member", "active", true).unwrap().status,
            MembershipStatus::Deactivated
        );
        assert_eq!(
            row("member", "invited", true).unwrap().status,
            MembershipStatus::Deactivated
        );
        assert!(row("root", "active", false).is_none());
    }

    #[test]
    fn eligibility_rules() {
        let member = row("member", "active", false).unwrap();
        assert!(member.can_join_team() && member.can_manage_people());
        let invited = row("member", "invited", false).unwrap();
        assert!(invited.can_join_team() && !invited.can_manage_people());
        let guest = row("guest", "active", false).unwrap();
        assert!(!guest.can_join_team() && !guest.can_manage_people());
        let gone = row("admin", "active", true).unwrap();
        assert!(!gone.can_join_team() && !gone.can_manage_people());
    }
}
