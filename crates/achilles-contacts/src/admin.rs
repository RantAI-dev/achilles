//! Org admin: invites, deactivation and reactivation, admin-issued password resets and reporting lines (W1-4 plan behaviours 1 to 11).

use std::sync::Arc;

use achilles_auth::{AuthService, MembershipHook, NewInvite, OrgRole, PreparedInvite};
use sqlx::PgPool;
use tokio::sync::Notify;
use uuid::Uuid;

use crate::caller::Caller;
use crate::error::ContactsError;
use crate::members::{
    MembershipStatus, find as find_membership, find_for_update as find_membership_for_update,
};
use crate::org_tuples::{revoke_org_tuples, write_org_tuples};
use crate::page::{Page, PageRequest};

/// One member of an organization as the admin API returns them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdminUser {
    pub id: Uuid,
    pub email: String,
    pub display_name: String,
    pub role: OrgRole,
    pub status: MembershipStatus,
    pub manager_id: Option<Uuid>,
    pub created_at: String,
}

/// Input for inviting a new member into the caller's organization.
#[derive(Clone, Debug)]
pub struct InviteUserInput {
    pub email: String,
    pub display_name: String,
    pub role: OrgRole,
}

/// Organization admin operations over PostgreSQL and [`AuthService`].
#[derive(Clone)]
pub struct OrgAdminService {
    pool: PgPool,
    auth: Arc<AuthService>,
    membership_hook: Arc<dyn MembershipHook>,
    outbox_wake: Option<Arc<Notify>>,
}

impl std::fmt::Debug for OrgAdminService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OrgAdminService").finish_non_exhaustive()
    }
}

type AdminUserRow = (
    Uuid,
    String,
    String,
    String,
    String,
    bool,
    Option<Uuid>,
    String,
);

impl OrgAdminService {
    #[must_use]
    pub fn new(
        pool: PgPool,
        auth: Arc<AuthService>,
        membership_hook: Arc<dyn MembershipHook>,
    ) -> Self {
        Self {
            pool,
            auth,
            membership_hook,
            outbox_wake: None,
        }
    }

    /// Binds the shared outbox dispatcher wake, notified after a commit that deleted tuples.
    #[must_use]
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    fn wake_outbox(&self) {
        if let Some(wake) = &self.outbox_wake {
            wake.notify_one();
        }
    }

    /// Lists every membership of the caller's organization in ascending user id order.
    pub async fn list_users(
        &self,
        caller: &Caller,
        page: PageRequest,
    ) -> Result<Page<AdminUser>, ContactsError> {
        caller.require_org_admin()?;
        let rows = sqlx::query_as::<_, AdminUserRow>(
            "SELECT om.user_id, e.email, u.display_name, om.role, u.status, \
                    om.deactivated_at IS NOT NULL, om.manager_id, \
                    to_char(om.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
             FROM org_members om \
             JOIN users u ON u.id = om.user_id \
             JOIN user_emails e ON e.user_id = u.id AND e.is_primary \
             WHERE om.org_id = $1 \
               AND ($2::uuid IS NULL OR om.user_id > $2) \
             ORDER BY om.user_id ASC \
             LIMIT $3",
        )
        .bind(caller.org_id)
        .bind(page.after)
        .bind(page.fetch_limit())
        .fetch_all(&self.pool)
        .await?;

        let users = rows
            .into_iter()
            .map(admin_user_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Page::from_rows(page, users, |u| u.id))
    }

    /// Invites a new member into the caller's organization. Mail is delivered only after commit.
    pub async fn invite_user(
        &self,
        caller: &Caller,
        input: InviteUserInput,
    ) -> Result<AdminUser, ContactsError> {
        let (user, prepared) = self
            .invite_user_with_id(caller, Uuid::now_v7(), input)
            .await?;
        self.auth.deliver_invite(prepared).await?;
        Ok(user)
    }

    /// Invites a new member with a caller-supplied `user_id` without delivering mail.
    ///
    /// seed-dev only; HTTP handlers never call this.
    pub async fn invite_user_with_id(
        &self,
        caller: &Caller,
        user_id: Uuid,
        input: InviteUserInput,
    ) -> Result<(AdminUser, PreparedInvite), ContactsError> {
        caller.require_org_admin()?;
        if !can_invite_role(caller.role, input.role) {
            return Err(ContactsError::PermissionDenied);
        }

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        recheck_caller(&mut tx, caller).await?;

        let audit = caller.audit_context()?;
        let prepared = self
            .auth
            .prepare_invite_with_id(
                &mut tx,
                user_id,
                NewInvite {
                    org_id: caller.org_id,
                    email: input.email,
                    display_name: input.display_name,
                    role: input.role,
                    invited_by: Some(caller.user_id),
                },
                &audit,
            )
            .await?;
        let user_id = prepared.user_id;

        caller
            .audit(
                &mut tx,
                "member.invited",
                "user",
                user_id,
                serde_json::json!({
                    "userId": user_id.to_string(),
                    "role": input.role.as_str(),
                }),
            )
            .await?;

        let user = fetch_admin_user(&mut *tx, caller.org_id, user_id).await?;
        tx.commit().await?;
        Ok((user, prepared))
    }

    /// Deactivates a membership in the caller's organization and revokes their org sessions.
    pub async fn deactivate_user(
        &self,
        caller: &Caller,
        target_user_id: Uuid,
    ) -> Result<AdminUser, ContactsError> {
        caller.require_org_admin()?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;

        // Lock all non-deactivated owner rows in deterministic order before locking any single
        // membership row when an owner targets another owner, preventing AB/BA deadlocks.
        let peek_role: Option<String> =
            sqlx::query_scalar("SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2")
                .bind(caller.org_id)
                .bind(target_user_id)
                .fetch_optional(&mut *tx)
                .await?;

        let active_owner_count = if peek_role.as_deref() == Some("owner")
            && caller.role == OrgRole::Owner
            && target_user_id != caller.user_id
        {
            Some(lock_active_owners(&mut tx, caller.org_id).await?)
        } else {
            None
        };

        recheck_caller(&mut tx, caller).await?;
        let Some(target) =
            find_membership_for_update(&mut tx, caller.org_id, target_user_id).await?
        else {
            return Err(ContactsError::NotFound);
        };

        if target.user_id == caller.user_id {
            return Err(ContactsError::Conflict(
                "You cannot deactivate your own membership.",
            ));
        }
        if !can_manage_target_role(caller.role, target.role) {
            return Err(ContactsError::PermissionDenied);
        }
        if target.status == MembershipStatus::Deactivated {
            return Err(ContactsError::Conflict(
                "This member is already deactivated.",
            ));
        }
        if target.role == OrgRole::Owner && target.status == MembershipStatus::Active {
            let active_owners = match active_owner_count {
                Some(count) => count,
                None => lock_active_owners(&mut tx, caller.org_id).await?,
            };
            if active_owners < 2 {
                return Err(ContactsError::Conflict(
                    "The organization must keep at least one active owner.",
                ));
            }
        }

        sqlx::query(
            "UPDATE org_members SET deactivated_at = now(), updated_at = now() \
             WHERE org_id = $1 AND user_id = $2",
        )
        .bind(caller.org_id)
        .bind(target_user_id)
        .execute(&mut *tx)
        .await?;

        self.auth
            .revoke_org_sessions(&mut tx, target_user_id, caller.org_id)
            .await?;

        // The org tuples go with the membership, in this transaction; each deleted
        // tuple emits its permission.revoked outbox row for the post-commit wake.
        let audit_ctx = caller.audit_context()?;
        revoke_org_tuples(
            &mut *tx,
            caller.org_id,
            target_user_id,
            target.role,
            &audit_ctx,
        )
        .await?;

        caller
            .audit(
                &mut tx,
                "member.deactivated",
                "user",
                target_user_id,
                serde_json::json!({
                    "userId": target_user_id.to_string(),
                    "role": target.role.as_str(),
                }),
            )
            .await?;

        self.membership_hook
            .membership_changed(&mut tx, caller.org_id, target_user_id, false)
            .await?;

        let user = fetch_admin_user(&mut *tx, caller.org_id, target_user_id).await?;
        tx.commit().await?;
        self.membership_hook.committed();
        self.wake_outbox();
        Ok(user)
    }

    /// Reactivates a deactivated membership in the caller's organization.
    pub async fn reactivate_user(
        &self,
        caller: &Caller,
        target_user_id: Uuid,
    ) -> Result<AdminUser, ContactsError> {
        caller.require_org_admin()?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        recheck_caller(&mut tx, caller).await?;
        let Some(target) =
            find_membership_for_update(&mut tx, caller.org_id, target_user_id).await?
        else {
            return Err(ContactsError::NotFound);
        };

        if target.user_id == caller.user_id {
            return Err(ContactsError::Conflict(
                "You cannot reactivate your own membership.",
            ));
        }
        if !can_manage_target_role(caller.role, target.role) {
            return Err(ContactsError::PermissionDenied);
        }

        let updated = sqlx::query(
            "UPDATE org_members SET deactivated_at = NULL, updated_at = now() \
             WHERE org_id = $1 AND user_id = $2 AND deactivated_at IS NOT NULL",
        )
        .bind(caller.org_id)
        .bind(target_user_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if updated == 0 {
            return Err(ContactsError::Conflict("This member is not deactivated."));
        }

        let audit_ctx = caller.audit_context()?;
        write_org_tuples(
            &mut *tx,
            caller.org_id,
            target_user_id,
            target.role,
            &audit_ctx,
        )
        .await?;

        caller
            .audit(
                &mut tx,
                "member.reactivated",
                "user",
                target_user_id,
                serde_json::json!({
                    "userId": target_user_id.to_string(),
                    "role": target.role.as_str(),
                }),
            )
            .await?;

        self.membership_hook
            .membership_changed(&mut tx, caller.org_id, target_user_id, true)
            .await?;

        let user = fetch_admin_user(&mut *tx, caller.org_id, target_user_id).await?;
        tx.commit().await?;
        self.membership_hook.committed();
        self.wake_outbox();
        Ok(user)
    }

    /// Issues a password reset link for an active single-org member of the caller's organization.
    pub async fn issue_password_reset(
        &self,
        caller: &Caller,
        target_user_id: Uuid,
    ) -> Result<(), ContactsError> {
        caller.require_org_admin()?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        recheck_caller(&mut tx, caller).await?;
        let Some(target) =
            find_membership_for_update(&mut tx, caller.org_id, target_user_id).await?
        else {
            return Err(ContactsError::NotFound);
        };

        if target.user_id == caller.user_id {
            return Err(ContactsError::Conflict(
                "You cannot issue a password reset for yourself.",
            ));
        }
        if !can_manage_target_role(caller.role, target.role) {
            return Err(ContactsError::PermissionDenied);
        }
        if target.status != MembershipStatus::Active {
            return Err(ContactsError::NotFound);
        }

        // An admin of one org must never be able to reset the password of a user who also belongs
        // to another organization (even if deactivated there).
        let in_another_org: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM org_members WHERE user_id = $1 AND org_id <> $2)",
        )
        .bind(target_user_id)
        .bind(caller.org_id)
        .fetch_one(&mut *tx)
        .await?;
        if in_another_org {
            return Err(ContactsError::PermissionDenied);
        }

        let prepared = self
            .auth
            .prepare_password_reset(&mut tx, target_user_id, Some(caller.user_id))
            .await?;

        caller
            .audit(
                &mut tx,
                "member.password_reset_issued",
                "user",
                target_user_id,
                serde_json::json!({ "userId": target_user_id.to_string() }),
            )
            .await?;

        tx.commit().await?;
        self.auth.deliver_password_reset(prepared).await?;
        Ok(())
    }

    /// Replaces any unused invite links for a pending single-org member and emails a fresh link.
    pub async fn resend_invite(
        &self,
        caller: &Caller,
        target_user_id: Uuid,
    ) -> Result<(), ContactsError> {
        caller.require_org_admin()?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        recheck_caller(&mut tx, caller).await?;
        let Some(target) =
            find_membership_for_update(&mut tx, caller.org_id, target_user_id).await?
        else {
            return Err(ContactsError::NotFound);
        };

        if !can_manage_target_role(caller.role, target.role) {
            return Err(ContactsError::PermissionDenied);
        }
        if target.status != MembershipStatus::Invited {
            return Err(ContactsError::InviteNotPending);
        }

        // Accepting the invite sets a password that opens every org the user belongs to.
        let in_another_org: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM org_members WHERE user_id = $1 AND org_id <> $2)",
        )
        .bind(target_user_id)
        .bind(caller.org_id)
        .fetch_one(&mut *tx)
        .await?;
        if in_another_org {
            return Err(ContactsError::PermissionDenied);
        }

        let prepared = match self
            .auth
            .prepare_invite_resend(&mut tx, target_user_id, Some(caller.user_id))
            .await
        {
            Ok(prepared) => prepared,
            Err(achilles_auth::AuthError::NotFound) => {
                return Err(ContactsError::InviteNotPending);
            }
            Err(err) => return Err(ContactsError::from(err)),
        };

        caller
            .audit(
                &mut tx,
                "member.invite_resent",
                "user",
                target_user_id,
                serde_json::json!({
                    "userId": target_user_id.to_string(),
                    "role": target.role.as_str(),
                }),
            )
            .await?;

        tx.commit().await?;
        self.auth.deliver_invite(prepared).await?;
        Ok(())
    }

    /// Sets or clears a member's reporting line (`manager_id`), guarding against cycles.
    pub async fn set_manager(
        &self,
        caller: &Caller,
        target_user_id: Uuid,
        manager_id: Option<Uuid>,
    ) -> Result<AdminUser, ContactsError> {
        caller.require_org_admin()?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // Serialize all reporting-line writes in this org before locking target rows or walking.
        sqlx::query(
            "SELECT pg_advisory_xact_lock(hashtextextended('org_manager:' || $1::text, 0))",
        )
        .bind(caller.org_id)
        .execute(&mut *tx)
        .await?;

        recheck_caller(&mut tx, caller).await?;
        let Some(target) =
            find_membership_for_update(&mut tx, caller.org_id, target_user_id).await?
        else {
            return Err(ContactsError::NotFound);
        };

        if target.status == MembershipStatus::Deactivated {
            return Err(ContactsError::Conflict(
                "Cannot change the manager of a deactivated member.",
            ));
        }
        if target.role == OrgRole::Guest {
            return Err(ContactsError::field(
                "/managerId",
                "invalid",
                "Guests cannot have a manager.",
            ));
        }

        if let Some(mgr_id) = manager_id {
            let manager = find_membership(&mut *tx, caller.org_id, mgr_id).await?;
            if !manager.is_some_and(|m| m.can_manage_people()) {
                return Err(ContactsError::field(
                    "/managerId",
                    "invalid",
                    "Manager must be an active, non-guest member of this organization.",
                ));
            }
            if mgr_id == target_user_id {
                return Err(ContactsError::field(
                    "/managerId",
                    "invalid",
                    "A member cannot be their own manager.",
                ));
            }
            if creates_manager_cycle(&mut tx, caller.org_id, target_user_id, mgr_id).await? {
                return Err(ContactsError::field(
                    "/managerId",
                    "invalid",
                    "Reporting lines cannot form a cycle.",
                ));
            }
        }

        if target.manager_id != manager_id {
            sqlx::query(
                "UPDATE org_members SET manager_id = $1, updated_at = now() \
                 WHERE org_id = $2 AND user_id = $3",
            )
            .bind(manager_id)
            .bind(caller.org_id)
            .bind(target_user_id)
            .execute(&mut *tx)
            .await?;

            caller
                .audit(
                    &mut tx,
                    "member.manager_changed",
                    "user",
                    target_user_id,
                    serde_json::json!({
                        "userId": target_user_id.to_string(),
                        "managerId": manager_id.map(|id| id.to_string()),
                    }),
                )
                .await?;
        }

        let user = fetch_admin_user(&mut *tx, caller.org_id, target_user_id).await?;
        tx.commit().await?;
        Ok(user)
    }
}

/// An admin may invite `admin`, `member` or `guest`; only an owner may invite `owner`.
const fn can_invite_role(caller_role: OrgRole, invite_role: OrgRole) -> bool {
    match caller_role {
        OrgRole::Owner => true,
        OrgRole::Admin => !matches!(invite_role, OrgRole::Owner),
        OrgRole::Member | OrgRole::Guest => false,
    }
}

/// An owner may target any other role; an admin may only target members and guests.
const fn can_manage_target_role(caller_role: OrgRole, target_role: OrgRole) -> bool {
    match caller_role {
        OrgRole::Owner => true,
        OrgRole::Admin => matches!(target_role, OrgRole::Member | OrgRole::Guest),
        OrgRole::Member | OrgRole::Guest => false,
    }
}

async fn recheck_caller(
    conn: &mut sqlx::PgConnection,
    caller: &Caller,
) -> Result<(), ContactsError> {
    let Some(current) = find_membership(&mut *conn, caller.org_id, caller.user_id).await? else {
        return Err(ContactsError::Unauthenticated);
    };
    if current.status != MembershipStatus::Active || current.role != caller.role {
        return Err(ContactsError::Unauthenticated);
    }
    Ok(())
}

/// `NO KEY UPDATE`, as in `members::find_for_update`: setting someone's manager to an owner takes a
/// key-share lock on that owner's row, and a full `FOR UPDATE` here deadlocks with it.
async fn lock_active_owners(
    conn: &mut sqlx::PgConnection,
    org_id: Uuid,
) -> Result<usize, ContactsError> {
    let rows = sqlx::query_as::<_, (Uuid, String)>(
        "SELECT om.user_id, u.status \
         FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         WHERE om.org_id = $1 AND om.role = 'owner' AND om.deactivated_at IS NULL \
         ORDER BY om.id FOR NO KEY UPDATE OF om",
    )
    .bind(org_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.iter().filter(|(_, status)| status == "active").count())
}

async fn creates_manager_cycle(
    conn: &mut sqlx::PgConnection,
    org_id: Uuid,
    target_user_id: Uuid,
    manager_id: Uuid,
) -> Result<bool, ContactsError> {
    // Walks all org memberships (including deactivated ones) with a depth cap of 1000 so
    // reactivating a deactivated manager can never uncover a hidden cycle.
    let has_cycle: bool = sqlx::query_scalar(
        "WITH RECURSIVE chain(user_id, manager_id, depth) AS ( \
             SELECT om.user_id, om.manager_id, 1 \
             FROM org_members om \
             WHERE om.org_id = $1 AND om.user_id = $2 \
             UNION ALL \
             SELECT om.user_id, om.manager_id, c.depth + 1 \
             FROM org_members om \
             JOIN chain c ON om.org_id = $1 AND om.user_id = c.manager_id \
             WHERE c.depth < 1000 \
         ) \
         SELECT EXISTS (SELECT 1 FROM chain WHERE user_id = $3 OR depth >= 1000)",
    )
    .bind(org_id)
    .bind(manager_id)
    .bind(target_user_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(has_cycle)
}

async fn fetch_admin_user<'e, E>(
    executor: E,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<AdminUser, ContactsError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let row = sqlx::query_as::<_, AdminUserRow>(
        "SELECT om.user_id, e.email, u.display_name, om.role, u.status, \
                om.deactivated_at IS NOT NULL, om.manager_id, \
                to_char(om.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         JOIN user_emails e ON e.user_id = u.id AND e.is_primary \
         WHERE om.org_id = $1 AND om.user_id = $2",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(executor)
    .await?
    .ok_or(ContactsError::NotFound)?;

    admin_user_from_row(row)
}

fn admin_user_from_row(
    (id, email, display_name, role, user_status, deactivated, manager_id, created_at): AdminUserRow,
) -> Result<AdminUser, ContactsError> {
    let role = role
        .parse::<OrgRole>()
        .map_err(|_| ContactsError::Database(sqlx::Error::Protocol("unknown org role".into())))?;
    let status = if deactivated {
        MembershipStatus::Deactivated
    } else if user_status == "active" {
        MembershipStatus::Active
    } else if user_status == "invited" {
        MembershipStatus::Invited
    } else {
        MembershipStatus::Deactivated
    };
    Ok(AdminUser {
        id,
        email,
        display_name,
        role,
        status,
        manager_id,
        created_at,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn invite_role_permissions_allow_owners_everything_and_admins_non_owners() {
        for role in [
            OrgRole::Owner,
            OrgRole::Admin,
            OrgRole::Member,
            OrgRole::Guest,
        ] {
            assert!(can_invite_role(OrgRole::Owner, role));
            assert!(!can_invite_role(OrgRole::Member, role));
            assert!(!can_invite_role(OrgRole::Guest, role));
        }
        assert!(!can_invite_role(OrgRole::Admin, OrgRole::Owner));
        assert!(can_invite_role(OrgRole::Admin, OrgRole::Admin));
        assert!(can_invite_role(OrgRole::Admin, OrgRole::Member));
        assert!(can_invite_role(OrgRole::Admin, OrgRole::Guest));
    }

    #[test]
    fn target_role_management_follows_hierarchy() {
        for target in [
            OrgRole::Owner,
            OrgRole::Admin,
            OrgRole::Member,
            OrgRole::Guest,
        ] {
            assert!(can_manage_target_role(OrgRole::Owner, target));
            assert!(!can_manage_target_role(OrgRole::Member, target));
            assert!(!can_manage_target_role(OrgRole::Guest, target));
        }
        assert!(!can_manage_target_role(OrgRole::Admin, OrgRole::Owner));
        assert!(!can_manage_target_role(OrgRole::Admin, OrgRole::Admin));
        assert!(can_manage_target_role(OrgRole::Admin, OrgRole::Member));
        assert!(can_manage_target_role(OrgRole::Admin, OrgRole::Guest));
    }

    #[test]
    fn admin_user_row_mapping_prefers_deactivated_over_user_status() {
        let id = Uuid::now_v7();
        let mgr = Uuid::now_v7();
        let active = admin_user_from_row((
            id,
            "a@b.test".to_owned(),
            "Ada".to_owned(),
            "member".to_owned(),
            "active".to_owned(),
            false,
            Some(mgr),
            "2026-12-03T08:30:00.000Z".to_owned(),
        ))
        .unwrap();
        assert_eq!(active.status, MembershipStatus::Active);
        assert_eq!(active.role, OrgRole::Member);
        assert_eq!(active.manager_id, Some(mgr));

        let deactivated_invited = admin_user_from_row((
            id,
            "a@b.test".to_owned(),
            "Ada".to_owned(),
            "owner".to_owned(),
            "invited".to_owned(),
            true,
            None,
            "2026-12-03T08:30:00.000Z".to_owned(),
        ))
        .unwrap();
        assert_eq!(deactivated_invited.status, MembershipStatus::Deactivated);
        assert_eq!(deactivated_invited.role, OrgRole::Owner);
    }
}
