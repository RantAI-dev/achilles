//! The internal directory: who a caller may see in their own org (W1-4 plan behaviours 21 to 23).

use achilles_auth::OrgRole;
use sqlx::PgPool;
use uuid::Uuid;

use crate::caller::Caller;
use crate::error::ContactsError;
use crate::page::{Page, PageRequest};

/// One active member visible in the caller's organization directory.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DirectoryEntry {
    pub id: Uuid,
    pub display_name: String,
    pub email: String,
    pub role: OrgRole,
    pub manager_id: Option<Uuid>,
    pub team_ids: Vec<Uuid>,
}

/// Internal directory queries scoped to the caller's organization and role visibility.
#[derive(Clone, Debug)]
pub struct DirectoryService {
    pool: PgPool,
}

type DirectoryRow = (Uuid, String, String, String, Option<Uuid>, Vec<Uuid>);

impl DirectoryService {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Lists active members visible to `caller` in ascending user id order.
    pub async fn list(
        &self,
        caller: &Caller,
        page: PageRequest,
    ) -> Result<Page<DirectoryEntry>, ContactsError> {
        let rows = if caller.is_guest() {
            sqlx::query_as::<_, DirectoryRow>(
                "SELECT om.user_id, u.display_name, e.email, om.role, \
                        NULL::uuid AS manager_id, ARRAY[]::uuid[] AS team_ids \
                 FROM org_members om \
                 JOIN users u ON u.id = om.user_id \
                 JOIN user_emails e ON e.user_id = u.id AND e.is_primary \
                 WHERE om.org_id = $1 \
                   AND om.user_id = $2 \
                   AND u.status = 'active' \
                   AND om.deactivated_at IS NULL \
                   AND ($3::uuid IS NULL OR om.user_id > $3) \
                 ORDER BY om.user_id ASC \
                 LIMIT $4",
            )
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(page.after)
            .bind(page.fetch_limit())
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query_as::<_, DirectoryRow>(
                "SELECT om.user_id, u.display_name, e.email, om.role, om.manager_id, \
                        COALESCE( \
                            ARRAY( \
                                SELECT tm.team_id \
                                FROM team_members tm \
                                WHERE tm.org_id = om.org_id AND tm.user_id = om.user_id \
                                ORDER BY tm.team_id ASC \
                            ), \
                            ARRAY[]::uuid[] \
                        ) AS team_ids \
                 FROM org_members om \
                 JOIN users u ON u.id = om.user_id \
                 JOIN user_emails e ON e.user_id = u.id AND e.is_primary \
                 WHERE om.org_id = $1 \
                   AND u.status = 'active' \
                   AND om.deactivated_at IS NULL \
                   AND ($2::uuid IS NULL OR om.user_id > $2) \
                 ORDER BY om.user_id ASC \
                 LIMIT $3",
            )
            .bind(caller.org_id)
            .bind(page.after)
            .bind(page.fetch_limit())
            .fetch_all(&self.pool)
            .await?
        };

        let entries = rows
            .into_iter()
            .map(entry_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Page::from_rows(page, entries, |e| e.id))
    }

    /// Returns one directory entry if `target_user_id` is in `caller`'s visible set, else `NotFound`.
    pub async fn get(
        &self,
        caller: &Caller,
        target_user_id: Uuid,
    ) -> Result<DirectoryEntry, ContactsError> {
        if caller.is_guest() && target_user_id != caller.user_id {
            return Err(ContactsError::NotFound);
        }

        let row = if caller.is_guest() {
            sqlx::query_as::<_, DirectoryRow>(
                "SELECT om.user_id, u.display_name, e.email, om.role, \
                        NULL::uuid AS manager_id, ARRAY[]::uuid[] AS team_ids \
                 FROM org_members om \
                 JOIN users u ON u.id = om.user_id \
                 JOIN user_emails e ON e.user_id = u.id AND e.is_primary \
                 WHERE om.org_id = $1 \
                   AND om.user_id = $2 \
                   AND u.status = 'active' \
                   AND om.deactivated_at IS NULL",
            )
            .bind(caller.org_id)
            .bind(caller.user_id)
            .fetch_optional(&self.pool)
            .await?
        } else {
            sqlx::query_as::<_, DirectoryRow>(
                "SELECT om.user_id, u.display_name, e.email, om.role, om.manager_id, \
                        COALESCE( \
                            ARRAY( \
                                SELECT tm.team_id \
                                FROM team_members tm \
                                WHERE tm.org_id = om.org_id AND tm.user_id = om.user_id \
                                ORDER BY tm.team_id ASC \
                            ), \
                            ARRAY[]::uuid[] \
                        ) AS team_ids \
                 FROM org_members om \
                 JOIN users u ON u.id = om.user_id \
                 JOIN user_emails e ON e.user_id = u.id AND e.is_primary \
                 WHERE om.org_id = $1 \
                   AND om.user_id = $2 \
                   AND u.status = 'active' \
                   AND om.deactivated_at IS NULL",
            )
            .bind(caller.org_id)
            .bind(target_user_id)
            .fetch_optional(&self.pool)
            .await?
        };

        let Some(row) = row else {
            return Err(ContactsError::NotFound);
        };
        entry_from_row(row)
    }
}

fn entry_from_row(
    (id, display_name, email, role, manager_id, team_ids): DirectoryRow,
) -> Result<DirectoryEntry, ContactsError> {
    let role = role
        .parse::<OrgRole>()
        .map_err(|_| ContactsError::Database(sqlx::Error::Protocol("unknown org role".into())))?;
    Ok(DirectoryEntry {
        id,
        display_name,
        email,
        role,
        manager_id,
        team_ids,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn entry_row_mapping_parses_role_and_keeps_team_ids() {
        let id = Uuid::now_v7();
        let mgr = Uuid::now_v7();
        let team = Uuid::now_v7();
        let entry = entry_from_row((
            id,
            "Ada".to_owned(),
            "ada@example.test".to_owned(),
            "admin".to_owned(),
            Some(mgr),
            vec![team],
        ))
        .unwrap();
        assert_eq!(entry.id, id);
        assert_eq!(entry.role, OrgRole::Admin);
        assert_eq!(entry.manager_id, Some(mgr));
        assert_eq!(entry.team_ids, vec![team]);
    }

    #[test]
    fn unknown_role_fails_cleanly() {
        let res = entry_from_row((
            Uuid::now_v7(),
            "Ada".to_owned(),
            "ada@example.test".to_owned(),
            "root".to_owned(),
            None,
            vec![],
        ));
        assert!(matches!(res, Err(ContactsError::Database(_))));
    }
}
