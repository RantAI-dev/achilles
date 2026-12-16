//! Read-only preflight classification for `seed-dev`: `Create`, `Skip` or `Conflict`.

#[path = "plan_calendar.rs"]
mod calendar;
#[path = "plan_chat.rs"]
mod chat;
#[path = "plan_meetings.rs"]
mod meetings;
#[path = "plan_room_media.rs"]
mod room_media;

use std::collections::{BTreeSet, HashMap};

use achilles_contacts::profile::{EncodedWorkingHours, validate_working_hours};
use sqlx::PgPool;
use sqlx::types::Uuid;

use calendar::plan_calendar;
pub(super) use calendar::{CalendarAction, CalendarPlan};
pub(super) use chat::{ConversationAction, MessageAction};
use chat::{check_chat_consistency, classify_conversation, classify_message};
pub(super) use meetings::MeetingAction;
use meetings::classify_meeting;
pub(super) use room_media::RoomMediaAction;
use room_media::classify_room_media;

use super::fixtures::{
    ContactSpec, DepartmentSpec, GroupSpec, OrgSpec, TeamSpec, UserSpec, ValidatedFixtures,
};
use super::fixtures_workspace::{WorkspacePlan, classify_workspace};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum OrgAction {
    Create,
    Skip,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum UserAction {
    Create,
    SetManager,
    Skip,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TeamAction {
    Create,
    Skip,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ContactAction {
    Create,
    Accept,
    Skip,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum DepartmentAction {
    Create,
    Skip,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum GroupAction {
    Create,
    Skip,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ProfileAction {
    Set,
    Skip,
}

#[derive(Debug)]
pub(super) struct SeedPlan {
    pub orgs: Vec<OrgAction>,
    pub users: Vec<UserAction>,
    pub teams: Vec<TeamAction>,
    pub contacts: Vec<ContactAction>,
    pub departments: Vec<DepartmentAction>,
    pub groups: Vec<GroupAction>,
    pub profiles: Vec<ProfileAction>,
    pub conversations: Vec<ConversationAction>,
    pub messages: Vec<MessageAction>,
    pub meetings: Vec<MeetingAction>,
    pub calendar: CalendarPlan,
    pub room_media: Vec<RoomMediaAction>,
    pub workspace: WorkspacePlan,
}

impl SeedPlan {
    pub(super) fn created_count(&self) -> usize {
        self.orgs
            .iter()
            .filter(|a| matches!(a, OrgAction::Create))
            .count()
            + self
                .users
                .iter()
                .filter(|a| matches!(a, UserAction::Create | UserAction::SetManager))
                .count()
            + self
                .teams
                .iter()
                .filter(|a| matches!(a, TeamAction::Create))
                .count()
            + self
                .contacts
                .iter()
                .filter(|a| matches!(a, ContactAction::Create | ContactAction::Accept))
                .count()
            + self
                .departments
                .iter()
                .filter(|a| matches!(a, DepartmentAction::Create))
                .count()
            + self
                .groups
                .iter()
                .filter(|a| matches!(a, GroupAction::Create))
                .count()
            + self
                .profiles
                .iter()
                .filter(|a| matches!(a, ProfileAction::Set))
                .count()
            + self
                .conversations
                .iter()
                .filter(|a| matches!(a, ConversationAction::Create))
                .count()
            + self
                .messages
                .iter()
                .filter(|a| matches!(a, MessageAction::Create))
                .count()
            + self
                .meetings
                .iter()
                .filter(|a| matches!(a, MeetingAction::Create))
                .count()
            + self.calendar.created_count()
            + self
                .room_media
                .iter()
                .filter(|a| !matches!(a, RoomMediaAction::Skip))
                .count()
            + self
                .workspace
                .spaces
                .iter()
                .filter(|a| matches!(a, super::fixtures_workspace::SpaceAction::Create))
                .count()
            + self
                .workspace
                .assets
                .iter()
                .filter(|a| matches!(a, super::fixtures_workspace::AssetAction::Create))
                .count()
    }

    pub(super) fn skipped_count(&self) -> usize {
        self.orgs
            .iter()
            .filter(|a| matches!(a, OrgAction::Skip))
            .count()
            + self
                .users
                .iter()
                .filter(|a| matches!(a, UserAction::Skip))
                .count()
            + self
                .teams
                .iter()
                .filter(|a| matches!(a, TeamAction::Skip))
                .count()
            + self
                .contacts
                .iter()
                .filter(|a| matches!(a, ContactAction::Skip))
                .count()
            + self
                .departments
                .iter()
                .filter(|a| matches!(a, DepartmentAction::Skip))
                .count()
            + self
                .groups
                .iter()
                .filter(|a| matches!(a, GroupAction::Skip))
                .count()
            + self
                .profiles
                .iter()
                .filter(|a| matches!(a, ProfileAction::Skip))
                .count()
            + self
                .conversations
                .iter()
                .filter(|a| matches!(a, ConversationAction::Skip))
                .count()
            + self
                .messages
                .iter()
                .filter(|a| matches!(a, MessageAction::Skip))
                .count()
            + self
                .meetings
                .iter()
                .filter(|a| matches!(a, MeetingAction::Skip))
                .count()
            + self.calendar.skipped_count()
            + self
                .room_media
                .iter()
                .filter(|a| matches!(a, RoomMediaAction::Skip))
                .count()
            + self
                .workspace
                .spaces
                .iter()
                .filter(|a| matches!(a, super::fixtures_workspace::SpaceAction::Skip))
                .count()
            + self
                .workspace
                .assets
                .iter()
                .filter(|a| matches!(a, super::fixtures_workspace::AssetAction::Skip))
                .count()
    }

    pub(super) fn has_writes(&self) -> bool {
        self.created_count() > 0
    }
}

pub(super) async fn build(
    pool: &PgPool,
    fixtures: &ValidatedFixtures,
    skip_room_media: bool,
) -> Result<SeedPlan, String> {
    let mut conn = pool.acquire().await.map_err(|err| err.to_string())?;

    let mut org_actions = Vec::with_capacity(fixtures.orgs.len());
    for org in &fixtures.orgs {
        org_actions.push(classify_org(&mut conn, org).await?);
    }

    let mut user_actions = Vec::with_capacity(fixtures.users.len());
    for user in &fixtures.users {
        user_actions.push(classify_user(&mut conn, user).await?);
    }

    check_org_user_consistency(fixtures, &org_actions, &user_actions)?;

    let mut team_actions = Vec::with_capacity(fixtures.teams.len());
    for team in &fixtures.teams {
        team_actions.push(classify_team(&mut conn, team).await?);
    }

    let mut contact_actions = Vec::with_capacity(fixtures.contacts.len());
    for contact in &fixtures.contacts {
        contact_actions.push(classify_contact(&mut conn, contact).await?);
    }

    let mut conv_actions = Vec::with_capacity(fixtures.conversations.len());
    for conv in &fixtures.conversations {
        conv_actions.push(classify_conversation(&mut conn, conv).await?);
    }

    let mut msg_actions = Vec::with_capacity(fixtures.messages.len());
    for msg in &fixtures.messages {
        msg_actions.push(classify_message(&mut conn, msg).await?);
    }

    check_chat_consistency(fixtures, &conv_actions, &msg_actions)?;

    let mut department_actions = Vec::with_capacity(fixtures.departments.len());
    for dept in &fixtures.departments {
        department_actions.push(classify_department(&mut conn, dept).await?);
    }

    let mut group_actions = Vec::with_capacity(fixtures.groups.len());
    for group in &fixtures.groups {
        group_actions.push(classify_group(&mut conn, group).await?);
    }

    let mut profile_actions = Vec::with_capacity(fixtures.users.len());
    for user in &fixtures.users {
        profile_actions.push(classify_profile(&mut conn, user).await?);
    }

    let mut meeting_actions = Vec::with_capacity(fixtures.meetings.len());
    for meeting in &fixtures.meetings {
        meeting_actions.push(classify_meeting(&mut conn, meeting).await?);
    }
    let calendar = plan_calendar(&mut conn, fixtures.calendar.as_ref()).await?;

    let workspace = classify_workspace(&mut conn, fixtures).await?;

    let mut room_media_actions = Vec::with_capacity(fixtures.room_media.len());
    for item in &fixtures.room_media {
        room_media_actions.push(if skip_room_media {
            RoomMediaAction::Skip
        } else {
            classify_room_media(&mut conn, item).await?
        });
    }

    Ok(SeedPlan {
        orgs: org_actions,
        users: user_actions,
        teams: team_actions,
        contacts: contact_actions,
        departments: department_actions,
        groups: group_actions,
        profiles: profile_actions,
        conversations: conv_actions,
        messages: msg_actions,
        meetings: meeting_actions,
        calendar,
        room_media: room_media_actions,
        workspace,
    })
}

async fn classify_org(conn: &mut sqlx::PgConnection, org: &OrgSpec) -> Result<OrgAction, String> {
    let existing = sqlx::query_scalar::<_, String>("SELECT name FROM organizations WHERE id = $1")
        .bind(org.id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| err.to_string())?;

    match existing {
        None => Ok(OrgAction::Create),
        Some(stored_name) if stored_name == org.name => Ok(OrgAction::Skip),
        Some(_) => Err(format!(
            "conflict: organization {} exists with a different name",
            org.id
        )),
    }
}

async fn classify_user(
    conn: &mut sqlx::PgConnection,
    user: &UserSpec,
) -> Result<UserAction, String> {
    let user_row = sqlx::query_as::<_, (String, String)>(
        "SELECT status, display_name FROM users WHERE id = $1",
    )
    .bind(user.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let email_owner = sqlx::query_scalar::<_, Uuid>(
        "SELECT user_id FROM user_emails WHERE email_normalized = $1",
    )
    .bind(&user.email_normalized)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some((status, display_name)) = user_row else {
        if email_owner.is_some() {
            return Err(format!(
                "conflict: user {} email is already owned by another user",
                user.id
            ));
        }
        return Ok(UserAction::Create);
    };

    if status == "invited" {
        return Err(format!(
            "conflict: user {} has status invited; drop the database and run seed-dev again",
            user.id
        ));
    }
    if status != "active" {
        return Err(format!(
            "conflict: user {} has status {status}, expected active",
            user.id
        ));
    }

    let primary_email = sqlx::query_scalar::<_, String>(
        "SELECT email_normalized FROM user_emails WHERE user_id = $1 AND is_primary",
    )
    .bind(user.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    if email_owner != Some(user.id)
        || primary_email.as_deref() != Some(user.email_normalized.as_str())
    {
        return Err(format!(
            "conflict: user {} primary email does not match fixture",
            user.id
        ));
    }

    if display_name != user.display_name {
        return Err(format!(
            "conflict: user {} display name does not match fixture",
            user.id
        ));
    }

    let memberships = sqlx::query_as::<_, (Uuid, String, bool, Option<Uuid>)>(
        "SELECT org_id, role, deactivated_at IS NOT NULL, manager_id \
         FROM org_members WHERE user_id = $1",
    )
    .bind(user.id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let [membership] = memberships.as_slice() else {
        return Err(format!(
            "conflict: user {} membership count does not match fixture",
            user.id
        ));
    };
    let (org_id, role, deactivated, stored_manager_id) = membership;
    if *org_id != user.org_id || role != user.role.as_str() || *deactivated {
        return Err(format!(
            "conflict: user {} organization membership does not match fixture",
            user.id
        ));
    }

    if *stored_manager_id == user.manager_id {
        Ok(UserAction::Skip)
    } else if stored_manager_id.is_none() && user.manager_id.is_some() {
        Ok(UserAction::SetManager)
    } else {
        Err(format!(
            "conflict: user {} manager does not match fixture",
            user.id
        ))
    }
}

fn check_org_user_consistency(
    fixtures: &ValidatedFixtures,
    org_actions: &[OrgAction],
    user_actions: &[UserAction],
) -> Result<(), String> {
    let mut org_action_by_id = HashMap::with_capacity(fixtures.orgs.len());
    for (org, &action) in fixtures.orgs.iter().zip(org_actions.iter()) {
        org_action_by_id.insert(org.id, action);
    }

    for (user, &action) in fixtures.users.iter().zip(user_actions.iter()) {
        let Some(&org_action) = org_action_by_id.get(&user.org_id) else {
            continue;
        };
        if org_action == OrgAction::Skip
            && user.role == achilles_auth::OrgRole::Owner
            && action == UserAction::Create
        {
            return Err(format!(
                "conflict: organization {} exists without its fixture owner {}",
                user.org_id, user.id
            ));
        }
        if org_action == OrgAction::Create && action != UserAction::Create {
            return Err(format!(
                "conflict: organization {} is missing while fixture user {} already exists",
                user.org_id, user.id
            ));
        }
    }

    Ok(())
}

async fn classify_team(
    conn: &mut sqlx::PgConnection,
    team: &TeamSpec,
) -> Result<TeamAction, String> {
    // `auto_space` is not compared: a database seeded before the fixture set it keeps its value.
    let existing = sqlx::query_as::<_, (Uuid, String, String, String, Uuid)>(
        "SELECT org_id, handle, name, description, lead_id FROM teams WHERE id = $1",
    )
    .bind(team.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some((org_id, handle, name, description, lead_id)) = existing else {
        let handle_owner =
            sqlx::query_scalar::<_, Uuid>("SELECT id FROM teams WHERE org_id = $1 AND handle = $2")
                .bind(team.org_id)
                .bind(&team.handle)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|err| err.to_string())?;
        if handle_owner.is_some() {
            return Err(format!(
                "conflict: team {} handle '{}' already exists in organization {}",
                team.id, team.handle, team.org_id
            ));
        }
        return Ok(TeamAction::Create);
    };

    if org_id != team.org_id
        || handle != team.handle
        || name != team.name
        || description != team.description
        || lead_id != team.lead_id
    {
        return Err(format!(
            "conflict: team {} fields do not match fixture",
            team.id
        ));
    }

    let members = sqlx::query_scalar::<_, Uuid>(
        "SELECT user_id FROM team_members WHERE org_id = $1 AND team_id = $2",
    )
    .bind(team.org_id)
    .bind(team.id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;
    let stored_roster: BTreeSet<Uuid> = members.into_iter().collect();
    if stored_roster != team.roster {
        return Err(format!(
            "conflict: team {} roster does not match fixture",
            team.id
        ));
    }

    Ok(TeamAction::Skip)
}

async fn classify_department(
    conn: &mut sqlx::PgConnection,
    dept: &DepartmentSpec,
) -> Result<DepartmentAction, String> {
    let existing = sqlx::query_as::<_, (Uuid, Option<Uuid>, String, Option<Uuid>)>(
        "SELECT org_id, parent_id, name, head_id FROM departments WHERE id = $1",
    )
    .bind(dept.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some(row) = existing else {
        let sibling = sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM departments \
             WHERE org_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND name = $3",
        )
        .bind(dept.org_id)
        .bind(dept.parent_id)
        .bind(&dept.name)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| err.to_string())?;
        if sibling.is_some() {
            return Err(format!(
                "conflict: a department named '{}' already exists under the same parent in organization {}",
                dept.name, dept.org_id
            ));
        }
        return Ok(DepartmentAction::Create);
    };

    let (org_id, parent_id, name, head_id) = row;
    if org_id != dept.org_id
        || parent_id != dept.parent_id
        || name != dept.name
        || head_id != dept.head_id
    {
        return Err(format!(
            "conflict: department {} fields do not match fixture",
            dept.id
        ));
    }
    Ok(DepartmentAction::Skip)
}

async fn classify_group(
    conn: &mut sqlx::PgConnection,
    group: &GroupSpec,
) -> Result<GroupAction, String> {
    let existing = sqlx::query_as::<_, (Uuid, String, String, String)>(
        "SELECT org_id, handle, name, description FROM user_groups WHERE id = $1",
    )
    .bind(group.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some((org_id, handle, name, description)) = existing else {
        let handle_owner = sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM user_groups WHERE org_id = $1 AND handle = $2",
        )
        .bind(group.org_id)
        .bind(&group.handle)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| err.to_string())?;
        if handle_owner.is_some() {
            return Err(format!(
                "conflict: user group {} handle '{}' already exists in organization {}",
                group.id, group.handle, group.org_id
            ));
        }
        return Ok(GroupAction::Create);
    };

    if org_id != group.org_id
        || handle != group.handle
        || name != group.name
        || description != group.description
    {
        return Err(format!(
            "conflict: user group {} fields do not match fixture",
            group.id
        ));
    }

    let members = sqlx::query_scalar::<_, Uuid>(
        "SELECT user_id FROM user_group_members WHERE org_id = $1 AND group_id = $2",
    )
    .bind(group.org_id)
    .bind(group.id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;
    let stored_roster: BTreeSet<Uuid> = members.into_iter().collect();
    if stored_roster != group.roster {
        return Err(format!(
            "conflict: user group {} roster does not match fixture",
            group.id
        ));
    }

    Ok(GroupAction::Skip)
}

async fn classify_profile(
    conn: &mut sqlx::PgConnection,
    user: &UserSpec,
) -> Result<ProfileAction, String> {
    let Some(profile) = &user.profile else {
        return Ok(ProfileAction::Skip);
    };
    let desired_wh = match &profile.work_hours {
        Some(wh) => {
            let mut errors = Vec::new();
            let encoded = validate_working_hours(wh, &mut errors)
                .ok_or_else(|| format!("conflict: user {} workHours do not validate", user.id))?;
            Some(encoded)
        }
        None => None,
    };

    let stored = sqlx::query_as::<
        _,
        (
            Option<Uuid>,
            String,
            Option<String>,
            Option<i16>,
            Option<i16>,
            Option<i16>,
        ),
    >(
        "SELECT department_id, job_title, time_zone, work_days, work_start_min, work_end_min \
         FROM org_members WHERE org_id = $1 AND user_id = $2",
    )
    .bind(user.org_id)
    .bind(user.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some((dept, title, tz, days, start_min, end_min)) = stored else {
        return Ok(ProfileAction::Set);
    };
    let stored_wh = match (days, start_min, end_min) {
        (Some(days), Some(start), Some(end)) => Some(EncodedWorkingHours {
            days_mask: days,
            start_min: start,
            end_min: end,
        }),
        (None, None, None) => None,
        _ => {
            return Err(format!(
                "conflict: user {} working hours are partially set",
                user.id
            ));
        }
    };

    let desired = (
        profile.department_id,
        profile.job_title.as_str(),
        profile.time_zone.as_deref(),
        desired_wh,
    );
    let found = (dept, title.as_str(), tz.as_deref(), stored_wh);
    if desired == found {
        return Ok(ProfileAction::Skip);
    }
    let stored_is_default =
        found.0.is_none() && found.1.is_empty() && found.2.is_none() && found.3.is_none();
    if !stored_is_default {
        return Err(format!(
            "conflict: user {} profile does not match fixture",
            user.id
        ));
    }
    Ok(ProfileAction::Set)
}

type StoredContactRow = (
    Uuid,
    Uuid,
    Option<Uuid>,
    Option<Uuid>,
    String,
    String,
    String,
);

async fn classify_contact(
    conn: &mut sqlx::PgConnection,
    contact: &ContactSpec,
) -> Result<ContactAction, String> {
    let req_row = fetch_contact_row(conn, contact.requester_row_id).await?;
    let rec_row = fetch_contact_row(conn, contact.recipient_row_id).await?;

    match (req_row, rec_row) {
        (Some(req), Some(rec)) => {
            let req_matches = matches_contact_row(
                &req,
                contact.requester_org_id,
                contact.requester_user_id,
                contact.recipient_user_id,
                contact.recipient_org_id,
                &contact.recipient_email_normalized,
                "outgoing",
            );
            let rec_matches = matches_contact_row(
                &rec,
                contact.recipient_org_id,
                contact.recipient_user_id,
                contact.requester_user_id,
                contact.requester_org_id,
                &contact.requester_email_normalized,
                "incoming",
            );
            if !req_matches || !rec_matches {
                return Err(format!(
                    "conflict: contact rows ({}, {}) do not match fixture",
                    contact.requester_row_id, contact.recipient_row_id
                ));
            }
            match (req.6.as_str(), rec.6.as_str()) {
                ("accepted", "accepted") => Ok(ContactAction::Skip),
                ("pending", "pending") => Ok(ContactAction::Accept),
                _ => Err(format!(
                    "conflict: contact rows ({}, {}) have unexpected status",
                    contact.requester_row_id, contact.recipient_row_id
                )),
            }
        }
        (None, None) => {
            let side_a = has_any_connection_row(
                conn,
                contact.requester_org_id,
                contact.requester_user_id,
                contact.recipient_user_id,
                &contact.recipient_email_normalized,
            )
            .await?;
            let side_b = has_any_connection_row(
                conn,
                contact.recipient_org_id,
                contact.recipient_user_id,
                contact.requester_user_id,
                &contact.requester_email_normalized,
            )
            .await?;
            if side_a || side_b {
                return Err(format!(
                    "conflict: contact connection already exists between users {} and {}",
                    contact.requester_user_id, contact.recipient_user_id
                ));
            }
            Ok(ContactAction::Create)
        }
        _ => Err(format!(
            "conflict: only one side of contact ({}, {}) exists",
            contact.requester_row_id, contact.recipient_row_id
        )),
    }
}

async fn fetch_contact_row(
    conn: &mut sqlx::PgConnection,
    row_id: Uuid,
) -> Result<Option<StoredContactRow>, String> {
    sqlx::query_as::<_, StoredContactRow>(
        "SELECT org_id, user_id, contact_user_id, contact_org_id, \
                contact_email_normalized, direction, status \
         FROM contact_connections WHERE id = $1",
    )
    .bind(row_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())
}

fn matches_contact_row(
    row: &StoredContactRow,
    expected_org_id: Uuid,
    expected_user_id: Uuid,
    expected_contact_user_id: Uuid,
    expected_contact_org_id: Uuid,
    expected_email_normalized: &str,
    expected_direction: &str,
) -> bool {
    row.0 == expected_org_id
        && row.1 == expected_user_id
        && row.2 == Some(expected_contact_user_id)
        && row.3 == Some(expected_contact_org_id)
        && row.4 == expected_email_normalized
        && row.5 == expected_direction
}

async fn has_any_connection_row(
    conn: &mut sqlx::PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    other_user_id: Uuid,
    other_email_normalized: &str,
) -> Result<bool, String> {
    sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(\
             SELECT 1 FROM contact_connections \
             WHERE org_id = $1 AND user_id = $2 \
               AND (contact_user_id = $3 OR contact_email_normalized = $4)\
         )",
    )
    .bind(org_id)
    .bind(user_id)
    .bind(other_user_id)
    .bind(other_email_normalized)
    .fetch_one(&mut *conn)
    .await
    .map_err(|err| err.to_string())
}
