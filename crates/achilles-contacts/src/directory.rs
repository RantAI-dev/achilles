//! The internal directory: who a caller may see in their own org (W1-4 plan behaviours 21 to 23).

use achilles_auth::OrgRole;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::caller::Caller;
use crate::error::ContactsError;
use crate::page::{Page, PageRequest};
use crate::profile::{WorkingHours, decode_working_hours};

/// One active member visible in the caller's organization directory.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DirectoryEntry {
    pub id: Uuid,
    pub display_name: String,
    pub email: String,
    pub role: OrgRole,
    pub manager_id: Option<Uuid>,
    pub team_ids: Vec<Uuid>,
    pub department_id: Option<Uuid>,
    pub job_title: String,
    pub time_zone: Option<String>,
    pub working_hours: Option<WorkingHours>,
}

/// Internal directory queries scoped to the caller's organization and role visibility.
#[derive(Clone, Debug)]
pub struct DirectoryService {
    pool: PgPool,
}

pub(crate) type DirectoryRow = (
    Uuid,
    String,
    String,
    String,
    Option<Uuid>,
    Vec<Uuid>,
    Option<Uuid>,
    String,
    Option<String>,
    Option<i16>,
    Option<i16>,
    Option<i16>,
);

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
                        NULL::uuid AS manager_id, ARRAY[]::uuid[] AS team_ids, \
                        NULL::uuid AS department_id, ''::text AS job_title, \
                        NULL::text AS time_zone, NULL::smallint AS work_days, \
                        NULL::smallint AS work_start_min, NULL::smallint AS work_end_min \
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
                        ) AS team_ids, \
                        om.department_id, om.job_title, om.time_zone, \
                        om.work_days, om.work_start_min, om.work_end_min \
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
                        NULL::uuid AS manager_id, ARRAY[]::uuid[] AS team_ids, \
                        NULL::uuid AS department_id, ''::text AS job_title, \
                        NULL::text AS time_zone, NULL::smallint AS work_days, \
                        NULL::smallint AS work_start_min, NULL::smallint AS work_end_min \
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
                        ) AS team_ids, \
                        om.department_id, om.job_title, om.time_zone, \
                        om.work_days, om.work_start_min, om.work_end_min \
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

/// Fetches a non-guest member's directory entry (active or invited) on `conn`.
pub(crate) async fn fetch_eligible_entry(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<Option<DirectoryEntry>, ContactsError> {
    let row = sqlx::query_as::<_, DirectoryRow>(
        "SELECT om.user_id, u.display_name, e.email, om.role, om.manager_id, \
                COALESCE( \
                    ARRAY( \
                        SELECT tm.team_id \
                        FROM team_members tm \
                        WHERE tm.org_id = om.org_id AND tm.user_id = om.user_id \
                        ORDER BY tm.team_id ASC \
                    ), \
                    ARRAY[]::uuid[] \
                ) AS team_ids, \
                om.department_id, om.job_title, om.time_zone, \
                om.work_days, om.work_start_min, om.work_end_min \
         FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         JOIN user_emails e ON e.user_id = u.id AND e.is_primary \
         WHERE om.org_id = $1 \
           AND om.user_id = $2 \
           AND u.status IN ('active', 'invited') \
           AND om.deactivated_at IS NULL \
           AND om.role <> 'guest'",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.map(entry_from_row).transpose()
}

pub(crate) fn entry_from_row(
    (
        id,
        display_name,
        email,
        role,
        manager_id,
        team_ids,
        department_id,
        job_title,
        time_zone,
        work_days,
        work_start_min,
        work_end_min,
    ): DirectoryRow,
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
        department_id,
        job_title,
        time_zone,
        working_hours: decode_working_hours(work_days, work_start_min, work_end_min),
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn entry_row_mapping_parses_role_and_keeps_profile_fields() {
        let id = Uuid::now_v7();
        let mgr = Uuid::now_v7();
        let team = Uuid::now_v7();
        let dept = Uuid::now_v7();
        let entry = entry_from_row((
            id,
            "Ada".to_owned(),
            "ada@example.test".to_owned(),
            "admin".to_owned(),
            Some(mgr),
            vec![team],
            Some(dept),
            "Staff Engineer".to_owned(),
            Some("Asia/Jakarta".to_owned()),
            Some(0b001_1111),
            Some(540),
            Some(1080),
        ))
        .unwrap();
        assert_eq!(entry.id, id);
        assert_eq!(entry.role, OrgRole::Admin);
        assert_eq!(entry.manager_id, Some(mgr));
        assert_eq!(entry.team_ids, vec![team]);
        assert_eq!(entry.department_id, Some(dept));
        assert_eq!(entry.job_title, "Staff Engineer");
        assert_eq!(entry.time_zone.as_deref(), Some("Asia/Jakarta"));
        assert_eq!(
            entry.working_hours,
            Some(WorkingHours {
                days: vec![1, 2, 3, 4, 5],
                start: "09:00".to_owned(),
                end: "18:00".to_owned(),
            })
        );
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
            None,
            String::new(),
            None,
            None,
            None,
            None,
        ));
        assert!(matches!(res, Err(ContactsError::Database(_))));
    }
}
