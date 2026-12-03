//! Executes the `Create`, `SetManager`, and `Accept` steps through the domain services.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;

use achilles_auth::{AuthService, ClientInfo, OrgRole};
use achilles_contacts::Caller;
use achilles_contacts::admin::{InviteUserInput, OrgAdminService};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_contacts::external::{ContactId, ExternalContactService};
use achilles_contacts::teams::{CreateTeam, TeamService};
use achilles_perm::PgPermissionService;
use sqlx::PgPool;
use sqlx::types::Uuid;

use super::DEV_PASSWORD;
use super::fixtures::{OrgSpec, UserSpec, ValidatedFixtures};
use super::plan::{ContactAction, OrgAction, SeedPlan, TeamAction, UserAction};

pub(super) async fn execute(
    pool: &PgPool,
    auth: Arc<AuthService>,
    fixtures: &ValidatedFixtures,
    plan: &SeedPlan,
) -> Result<(), String> {
    let client = ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: Some("achilles-server seed-dev".to_owned()),
    };
    let owners_by_org = owners_map(&fixtures.orgs, &fixtures.users)?;

    create_orgs(pool, &auth, fixtures, plan, &owners_by_org, &client).await?;

    let org_admin = OrgAdminService::new(pool.clone(), Arc::clone(&auth));
    invite_non_owners(&org_admin, &auth, fixtures, plan, &owners_by_org, &client).await?;
    apply_managers(&org_admin, fixtures, plan, &owners_by_org).await?;
    create_teams(pool, fixtures, plan, &owners_by_org).await?;
    apply_contacts(pool, fixtures, plan).await?;

    Ok(())
}

fn owners_map<'a>(
    orgs: &[OrgSpec],
    users: &'a [UserSpec],
) -> Result<HashMap<Uuid, &'a UserSpec>, String> {
    let mut owners = HashMap::with_capacity(orgs.len());
    for org in orgs {
        let owner = users
            .iter()
            .find(|u| u.org_id == org.id && u.role == OrgRole::Owner)
            .ok_or_else(|| format!("missing owner for organization {}", org.id))?;
        owners.insert(org.id, owner);
    }
    Ok(owners)
}

async fn create_orgs(
    pool: &PgPool,
    auth: &AuthService,
    fixtures: &ValidatedFixtures,
    plan: &SeedPlan,
    owners_by_org: &HashMap<Uuid, &UserSpec>,
    client: &ClientInfo,
) -> Result<(), String> {
    for (org, &action) in fixtures.orgs.iter().zip(plan.orgs.iter()) {
        if action != OrgAction::Create {
            continue;
        }
        let owner = owners_by_org
            .get(&org.id)
            .ok_or_else(|| format!("missing owner for organization {}", org.id))?;

        let mut tx = pool.begin().await.map_err(|err| err.to_string())?;
        let prepared = create_org_with_owner(
            &mut tx,
            auth,
            OrgCreation::Seed,
            org.id,
            &org.name,
            owner.id,
            &owner.email,
            &owner.display_name,
        )
        .await
        .map_err(|err| err.to_string())?;
        tx.commit().await.map_err(|err| err.to_string())?;

        activate_and_logout(auth, &prepared.link, client).await?;
    }
    Ok(())
}

async fn invite_non_owners(
    org_admin: &OrgAdminService,
    auth: &AuthService,
    fixtures: &ValidatedFixtures,
    plan: &SeedPlan,
    owners_by_org: &HashMap<Uuid, &UserSpec>,
    client: &ClientInfo,
) -> Result<(), String> {
    for (user, &action) in fixtures.users.iter().zip(plan.users.iter()) {
        if action != UserAction::Create || user.role == OrgRole::Owner {
            continue;
        }
        let caller = owner_caller(owners_by_org, user.org_id)?;
        let (_created, prepared) = org_admin
            .invite_user_with_id(
                &caller,
                user.id,
                InviteUserInput {
                    email: user.email.clone(),
                    display_name: user.display_name.clone(),
                    role: user.role,
                },
            )
            .await
            .map_err(|err| err.to_string())?;

        activate_and_logout(auth, &prepared.link, client).await?;
    }
    Ok(())
}

async fn apply_managers(
    org_admin: &OrgAdminService,
    fixtures: &ValidatedFixtures,
    plan: &SeedPlan,
    owners_by_org: &HashMap<Uuid, &UserSpec>,
) -> Result<(), String> {
    for (user, &action) in fixtures.users.iter().zip(plan.users.iter()) {
        if !matches!(action, UserAction::Create | UserAction::SetManager) {
            continue;
        }
        if user.manager_id.is_none() {
            continue;
        }
        let caller = owner_caller(owners_by_org, user.org_id)?;
        org_admin
            .set_manager(&caller, user.id, user.manager_id)
            .await
            .map_err(|err| err.to_string())?;
    }
    Ok(())
}

async fn create_teams(
    pool: &PgPool,
    fixtures: &ValidatedFixtures,
    plan: &SeedPlan,
    owners_by_org: &HashMap<Uuid, &UserSpec>,
) -> Result<(), String> {
    let perm = Arc::new(PgPermissionService::new(pool.clone()));
    let service = TeamService::new(pool.clone(), perm);
    for (team, &action) in fixtures.teams.iter().zip(plan.teams.iter()) {
        if action != TeamAction::Create {
            continue;
        }
        let caller = owner_caller(owners_by_org, team.org_id)?;
        service
            .create_with_id(
                &caller,
                team.id,
                CreateTeam {
                    handle: team.handle.clone(),
                    name: team.name.clone(),
                    description: team.description.clone(),
                    lead_id: team.lead_id.to_string(),
                    member_ids: team.member_ids.iter().map(Uuid::to_string).collect(),
                    auto_space: false,
                },
            )
            .await
            .map_err(|err| err.to_string())?;
    }
    Ok(())
}

async fn apply_contacts(
    pool: &PgPool,
    fixtures: &ValidatedFixtures,
    plan: &SeedPlan,
) -> Result<(), String> {
    let service = ExternalContactService::new(pool.clone());
    for (contact, &action) in fixtures.contacts.iter().zip(plan.contacts.iter()) {
        match action {
            ContactAction::Skip => {}
            ContactAction::Create => {
                let requester = Caller {
                    user_id: contact.requester_user_id,
                    org_id: contact.requester_org_id,
                    role: contact.requester_role,
                    request_id: None,
                };
                service
                    .request_with_ids(
                        &requester,
                        &contact.recipient_email,
                        contact.requester_row_id,
                        contact.recipient_row_id,
                    )
                    .await
                    .map_err(|err| err.to_string())?;

                let recipient = Caller {
                    user_id: contact.recipient_user_id,
                    org_id: contact.recipient_org_id,
                    role: contact.recipient_role,
                    request_id: None,
                };
                service
                    .accept(&recipient, ContactId::from(contact.recipient_row_id))
                    .await
                    .map_err(|err| err.to_string())?;
            }
            ContactAction::Accept => {
                let recipient = Caller {
                    user_id: contact.recipient_user_id,
                    org_id: contact.recipient_org_id,
                    role: contact.recipient_role,
                    request_id: None,
                };
                service
                    .accept(&recipient, ContactId::from(contact.recipient_row_id))
                    .await
                    .map_err(|err| err.to_string())?;
            }
        }
    }
    Ok(())
}

fn owner_caller(owners_by_org: &HashMap<Uuid, &UserSpec>, org_id: Uuid) -> Result<Caller, String> {
    let owner = owners_by_org
        .get(&org_id)
        .ok_or_else(|| format!("missing owner for organization {org_id}"))?;
    Ok(Caller {
        user_id: owner.id,
        org_id,
        role: OrgRole::Owner,
        request_id: None,
    })
}

async fn activate_and_logout(
    auth: &AuthService,
    invite_link: &str,
    client: &ClientInfo,
) -> Result<(), String> {
    let token = invite_link
        .rsplit_once("/invite/")
        .map(|(_, token)| token)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "unexpected invite link format".to_owned())?;
    let session = auth
        .accept_invite(token, DEV_PASSWORD, None, client)
        .await
        .map_err(|err| err.to_string())?;
    auth.logout(&session.token)
        .await
        .map_err(|err| err.to_string())?;
    Ok(())
}
