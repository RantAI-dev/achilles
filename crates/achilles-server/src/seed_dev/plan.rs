//! Read-only preflight classification for `seed-dev`: `Create`, `Skip` or `Conflict`.

#[path = "plan_chat.rs"]
mod chat;

use std::collections::{BTreeSet, HashMap};

use sqlx::PgPool;
use sqlx::types::Uuid;

pub(super) use chat::{ConversationAction, MessageAction};
use chat::{check_chat_consistency, classify_conversation, classify_message};

use super::fixtures::{ContactSpec, OrgSpec, TeamSpec, UserSpec, ValidatedFixtures};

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

#[derive(Debug)]
pub(super) struct SeedPlan {
    pub orgs: Vec<OrgAction>,
    pub users: Vec<UserAction>,
    pub teams: Vec<TeamAction>,
    pub contacts: Vec<ContactAction>,
    pub conversations: Vec<ConversationAction>,
    pub messages: Vec<MessageAction>,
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
                .conversations
                .iter()
                .filter(|a| matches!(a, ConversationAction::Create))
                .count()
            + self
                .messages
                .iter()
                .filter(|a| matches!(a, MessageAction::Create))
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
                .conversations
                .iter()
                .filter(|a| matches!(a, ConversationAction::Skip))
                .count()
            + self
                .messages
                .iter()
                .filter(|a| matches!(a, MessageAction::Skip))
                .count()
    }

    pub(super) fn has_writes(&self) -> bool {
        self.created_count() > 0
    }
}

pub(super) async fn build(pool: &PgPool, fixtures: &ValidatedFixtures) -> Result<SeedPlan, String> {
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

    Ok(SeedPlan {
        orgs: org_actions,
        users: user_actions,
        teams: team_actions,
        contacts: contact_actions,
        conversations: conv_actions,
        messages: msg_actions,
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
    let existing = sqlx::query_as::<_, (Uuid, String, String, String, Uuid, bool)>(
        "SELECT org_id, handle, name, description, lead_id, auto_space \
         FROM teams WHERE id = $1",
    )
    .bind(team.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some((org_id, handle, name, description, lead_id, auto_space)) = existing else {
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
        || auto_space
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
