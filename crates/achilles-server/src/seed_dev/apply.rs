//! Executes the `Create`, `SetManager`, and `Accept` steps through the domain services.

#[path = "apply_calendar.rs"]
mod calendar;
#[path = "apply_room_media.rs"]
mod room_media;

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;

use achilles_auth::{AuthService, ClientInfo, NoopMembershipHook, OrgRole};
use achilles_blobs::BlobService;
use achilles_contacts::Caller;
use achilles_contacts::admin::{InviteUserInput, OrgAdminService};
use achilles_contacts::bootstrap::{OrgCreation, create_org_with_owner};
use achilles_contacts::departments::{CreateDepartment, DepartmentService};
use achilles_contacts::external::{ContactId, ExternalContactService};
use achilles_contacts::profile::{ProfileService, UpdateMemberProfile};
use achilles_contacts::teams::{CreateTeam, TeamService};
use achilles_contacts::user_groups::{CreateUserGroup, UserGroupService};
use achilles_meetings::{
    Caller as MeetingCaller, MeetingService, SeedMeetingInput, SeedMeetingParticipant,
};
use achilles_message::{
    Caller as MessageCaller, ConversationKind, CreateChannelInput, MessageService, PreparedChannel,
    PreparedDm, PreparedExtDm, PreparedSend,
};
use achilles_perm::PgPermissionService;
use sqlx::PgPool;
use sqlx::types::Uuid;
use tokio::sync::Notify;

use super::DEV_PASSWORD;
use super::fixtures::{OrgSpec, UserSpec, ValidatedFixtures};
use super::plan::{
    ContactAction, ConversationAction, DepartmentAction, GroupAction, MeetingAction, MessageAction,
    OrgAction, ProfileAction, SeedPlan, TeamAction, UserAction,
};

/// A fixture conversation's validated write input, resolved against committed data before the
/// seed's write transaction opens (decision 29).
enum PreparedConversation {
    Channel(PreparedChannel),
    Dm(PreparedDm),
    ExtDm(PreparedExtDm),
}

pub(super) async fn execute(
    pool: &PgPool,
    auth: Arc<AuthService>,
    blobs: Option<&BlobService>,
    fixtures: &ValidatedFixtures,
    plan: &SeedPlan,
) -> Result<(), String> {
    let client = ClientInfo {
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        user_agent: Some("achilles-server seed-dev".to_owned()),
    };
    let owners_by_org = owners_map(&fixtures.orgs, &fixtures.users)?;

    create_orgs(pool, &auth, fixtures, plan, &owners_by_org, &client).await?;

    let org_admin = OrgAdminService::new(
        pool.clone(),
        Arc::clone(&auth),
        Arc::new(NoopMembershipHook),
    );
    invite_non_owners(&org_admin, &auth, fixtures, plan, &owners_by_org, &client).await?;
    apply_managers(&org_admin, fixtures, plan, &owners_by_org).await?;
    create_teams(pool, fixtures, plan, &owners_by_org).await?;
    super::fixtures_workspace::apply_workspace(pool, fixtures, &plan.workspace).await?;
    apply_contacts(pool, fixtures, plan).await?;
    apply_chat(pool, fixtures, plan).await?;
    apply_meetings(pool, fixtures, plan).await?;
    apply_directory(pool, fixtures, plan, &owners_by_org).await?;
    calendar::apply_calendar(pool, fixtures, plan, &owners_by_org).await?;
    room_media::apply_room_media(pool, blobs, fixtures, plan, &owners_by_org).await?;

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
    let service = TeamService::new(pool.clone(), perm)
        .with_space_provisioner(Arc::new(achilles_workspace::PgTeamSpaceProvisioner::new()));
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
                    auto_space: team.auto_space,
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

async fn apply_chat(
    pool: &PgPool,
    fixtures: &ValidatedFixtures,
    plan: &SeedPlan,
) -> Result<(), String> {
    let has_chat_writes = plan.conversations.contains(&ConversationAction::Create)
        || plan.messages.contains(&MessageAction::Create);
    if !has_chat_writes {
        return Ok(());
    }

    let users_by_id: HashMap<Uuid, &UserSpec> = fixtures.users.iter().map(|u| (u.id, u)).collect();
    let perm = Arc::new(PgPermissionService::new(pool.clone()));
    let notify = Arc::new(Notify::new());
    let service = MessageService::new(pool.clone(), perm, notify);

    // Decision 29 applies to the seed too: every read that takes its own pool connection (member
    // resolution, the ext contact rule, message validation) runs against committed data before
    // the transaction opens, so the write transaction below never waits on a second pool
    // connection — with ACHILLES_DB_MAX_CONNECTIONS=1 that wait would time the seed out.
    let mut prepared_convs: Vec<(Uuid, MessageCaller, PreparedConversation)> = Vec::new();
    for (conv, &action) in fixtures.conversations.iter().zip(plan.conversations.iter()) {
        if action != ConversationAction::Create {
            continue;
        }
        let caller = message_caller(&users_by_id, conv.created_by)?;
        let prepared = match conv.kind {
            ConversationKind::Channel => {
                let member_ids: Vec<String> = conv
                    .member_ids
                    .iter()
                    .filter(|id| **id != conv.created_by)
                    .map(Uuid::to_string)
                    .collect();
                PreparedConversation::Channel(
                    service
                        .prepare_channel_with_id(
                            &caller,
                            conv.id,
                            CreateChannelInput {
                                is_external: false,
                                name: conv.name.clone().unwrap_or_default(),
                                description: conv.description.clone(),
                                member_ids,
                            },
                        )
                        .await
                        .map_err(|err| err.to_string())?,
                )
            }
            ConversationKind::Dm => {
                let peer_id = conv
                    .member_ids
                    .iter()
                    .copied()
                    .find(|id| *id != conv.created_by)
                    .ok_or_else(|| format!("dm {} missing peer", conv.id))?;
                PreparedConversation::Dm(
                    service
                        .prepare_dm_with_id(&caller, conv.id, peer_id)
                        .await
                        .map_err(|err| err.to_string())?,
                )
            }
            ConversationKind::ExtDm => {
                let peer_id = conv
                    .member_ids
                    .iter()
                    .copied()
                    .find(|id| *id != conv.created_by)
                    .ok_or_else(|| format!("ext_dm {} missing peer", conv.id))?;
                PreparedConversation::ExtDm(
                    service
                        .prepare_ext_dm_with_id(&caller, conv.id, peer_id)
                        .await
                        .map_err(|err| err.to_string())?,
                )
            }
        };
        prepared_convs.push((conv.id, caller, prepared));
    }

    let mut prepared_msgs: Vec<(Uuid, MessageCaller, Uuid, PreparedSend)> = Vec::new();
    for (msg, &action) in fixtures.messages.iter().zip(plan.messages.iter()) {
        if action != MessageAction::Create {
            continue;
        }
        let sender = message_caller(&users_by_id, msg.sender_id)?;
        let prepared = service
            .prepare_send_with_id(&sender, msg.id, msg.body.clone(), Vec::new())
            .await
            .map_err(|err| err.to_string())?;
        prepared_msgs.push((msg.conversation_id, sender, msg.id, prepared));
    }

    // One transaction for the whole chat write set: a failure mid-apply leaves no chat rows at
    // all, so the next run starts clean. The outbox rows are marked published before the commit
    // and nothing notifies the dispatcher, so seed data is never delivered as live events.
    let mut tx = pool.begin().await.map_err(|err| err.to_string())?;
    let mut outbox_ids: Vec<Uuid> = Vec::new();

    for (conversation_id, caller, prepared) in prepared_convs {
        let created_outbox_id = match prepared {
            PreparedConversation::Channel(channel) => {
                let (_conv, outbox_id) = service
                    .create_channel_with_id_in_tx(&mut tx, &caller, conversation_id, channel)
                    .await
                    .map_err(|err| err.to_string())?;
                Some(outbox_id)
            }
            PreparedConversation::Dm(dm) => {
                let (_outcome, outbox_id) = service
                    .create_dm_with_id_in_tx(&mut tx, &caller, conversation_id, dm)
                    .await
                    .map_err(|err| err.to_string())?;
                outbox_id
            }
            PreparedConversation::ExtDm(ext_dm) => {
                let (_outcome, outbox_id) = service
                    .create_ext_dm_with_id_in_tx(&mut tx, &caller, conversation_id, ext_dm)
                    .await
                    .map_err(|err| err.to_string())?;
                outbox_id
            }
        };
        // `None` means the dm_key was already held by another conversation; the seed refuses.
        let Some(outbox_id) = created_outbox_id else {
            return Err(format!(
                "conversation {} collided with an existing conversation",
                conversation_id
            ));
        };
        outbox_ids.push(outbox_id);
    }

    let mut last_seq_by_conv: HashMap<Uuid, i64> = HashMap::new();
    for (conversation_id, sender, message_id, prepared) in prepared_msgs {
        let (sent, outbox_id) = service
            .send_with_id_in_tx(&mut tx, &sender, conversation_id, message_id, prepared)
            .await
            .map_err(|err| err.to_string())?;
        last_seq_by_conv.insert(conversation_id, sent.seq);
        if let Some(outbox_id) = outbox_id {
            outbox_ids.push(outbox_id);
        }
    }

    // Only set read cursors on conversations created in this run (decision 13); skip existing
    // conversations so live users' cursors are never moved backward.
    for (conv, &action) in fixtures.conversations.iter().zip(plan.conversations.iter()) {
        if action != ConversationAction::Create {
            continue;
        }
        let last_seq = last_seq_by_conv.get(&conv.id).copied().unwrap_or(0);
        for &member_id in &conv.member_ids {
            let member = users_by_id
                .get(&member_id)
                .ok_or_else(|| format!("unknown fixture user {member_id}"))?;
            let unread = conv.unread_by_user.get(&member_id).copied().unwrap_or(0);
            let target_seq = (last_seq - unread).max(0);
            service
                .seed_set_last_read_seq_in_tx(
                    &mut tx,
                    conv.id,
                    member.org_id,
                    member.id,
                    target_seq,
                )
                .await
                .map_err(|err| err.to_string())?;
        }
    }

    service
        .seed_mark_outbox_published_in_tx(&mut tx, &outbox_ids)
        .await
        .map_err(|err| err.to_string())?;

    tx.commit().await.map_err(|err| err.to_string())?;

    Ok(())
}

async fn apply_meetings(
    pool: &PgPool,
    fixtures: &ValidatedFixtures,
    plan: &SeedPlan,
) -> Result<(), String> {
    if !plan
        .meetings
        .iter()
        .any(|a| matches!(a, MeetingAction::Create))
    {
        return Ok(());
    }

    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(pool.clone()));
    let service = MeetingService::new(pool.clone(), perm, None, "");
    let mut tx = pool.begin().await.map_err(|err| err.to_string())?;

    for (meeting, &action) in fixtures.meetings.iter().zip(plan.meetings.iter()) {
        if action != MeetingAction::Create {
            continue;
        }
        let caller = MeetingCaller {
            user_id: meeting.host_id,
            org_id: meeting.host_org_id,
            role: meeting.host_role,
            request_id: None,
        };
        let input = SeedMeetingInput {
            id: meeting.id,
            host_participant_id: Uuid::now_v7(),
            kind: meeting.kind,
            title: meeting.title.clone(),
            participants: meeting
                .participants
                .iter()
                .map(|&(user_id, role)| SeedMeetingParticipant {
                    id: Uuid::now_v7(),
                    user_id,
                    role,
                })
                .collect(),
        };
        service
            .seed_meeting_in_tx(&mut tx, &caller, input)
            .await
            .map_err(|err| err.to_string())?;
    }

    tx.commit().await.map_err(|err| err.to_string())?;
    Ok(())
}

/// Creates the W2-7 directory rows through the domain services: departments (parents before
/// children), then user groups, then the member profiles that may reference both.
async fn apply_directory(
    pool: &PgPool,
    fixtures: &ValidatedFixtures,
    plan: &SeedPlan,
    owners_by_org: &HashMap<Uuid, &UserSpec>,
) -> Result<(), String> {
    let departments = DepartmentService::new(pool.clone());
    for (dept, &action) in fixtures.departments.iter().zip(plan.departments.iter()) {
        if action != DepartmentAction::Create {
            continue;
        }
        let caller = owner_caller(owners_by_org, dept.org_id)?;
        departments
            .create_with_id(
                &caller,
                dept.id,
                CreateDepartment {
                    name: dept.name.clone(),
                    parent_id: dept.parent_id.map(|id| id.to_string()),
                    head_id: dept.head_id.map(|id| id.to_string()),
                },
            )
            .await
            .map_err(|err| err.to_string())?;
    }

    let groups = UserGroupService::new(pool.clone());
    for (group, &action) in fixtures.groups.iter().zip(plan.groups.iter()) {
        if action != GroupAction::Create {
            continue;
        }
        let caller = owner_caller(owners_by_org, group.org_id)?;
        groups
            .create_with_id(
                &caller,
                group.id,
                CreateUserGroup {
                    handle: group.handle.clone(),
                    name: group.name.clone(),
                    description: group.description.clone(),
                    member_ids: group.member_ids.iter().map(Uuid::to_string).collect(),
                },
            )
            .await
            .map_err(|err| err.to_string())?;
    }

    let profiles = ProfileService::new(pool.clone());
    for (user, &action) in fixtures.users.iter().zip(plan.profiles.iter()) {
        let Some(profile) = user.profile.as_ref() else {
            continue;
        };
        if action != ProfileAction::Set {
            continue;
        }
        let caller = owner_caller(owners_by_org, user.org_id)?;
        profiles
            .update(
                &caller,
                user.id,
                UpdateMemberProfile {
                    department_id: Some(profile.department_id.map(|id| id.to_string())),
                    job_title: Some(Some(profile.job_title.clone())),
                    time_zone: Some(profile.time_zone.clone()),
                    working_hours: Some(profile.work_hours.clone()),
                },
            )
            .await
            .map_err(|err| err.to_string())?;
    }

    Ok(())
}

fn message_caller(
    users_by_id: &HashMap<Uuid, &UserSpec>,
    user_id: Uuid,
) -> Result<MessageCaller, String> {
    let user = users_by_id
        .get(&user_id)
        .ok_or_else(|| format!("unknown fixture user {user_id}"))?;
    Ok(MessageCaller {
        user_id: user.id,
        org_id: user.org_id,
        role: user.role,
        request_id: None,
    })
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
