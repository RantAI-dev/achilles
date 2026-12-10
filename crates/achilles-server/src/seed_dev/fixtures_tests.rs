#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

use std::path::PathBuf;

use super::chat::{RawChat, RawConversation, RawMessage};
use super::*;

fn base_org() -> RawOrg {
    RawOrg {
        id: "11111111-1111-4111-8111-111111111111".to_owned(),
        name: "Acme".to_owned(),
    }
}

fn base_users() -> Vec<RawUser> {
    vec![
        RawUser {
            id: "22222222-2222-4222-8222-222222222221".to_owned(),
            name: "Owner One".to_owned(),
            email: "owner@acme.test".to_owned(),
            org_role: "owner".to_owned(),
            manager_id: None,
            role: None,
            department_id: None,
            time_zone: None,
            work_hours: None,
        },
        RawUser {
            id: "22222222-2222-4222-8222-222222222222".to_owned(),
            name: "Member Two".to_owned(),
            email: "member@acme.test".to_owned(),
            org_role: "member".to_owned(),
            manager_id: Some("22222222-2222-4222-8222-222222222221".to_owned()),
            role: None,
            department_id: None,
            time_zone: None,
            work_hours: None,
        },
        RawUser {
            id: "22222222-2222-4222-8222-222222222223".to_owned(),
            name: "Guest Three".to_owned(),
            email: "guest@acme.test".to_owned(),
            org_role: "guest".to_owned(),
            manager_id: None,
            role: None,
            department_id: None,
            time_zone: None,
            work_hours: None,
        },
    ]
}

fn base_teams() -> Vec<RawTeam> {
    vec![RawTeam {
        id: "33333333-3333-4333-8333-333333333331".to_owned(),
        name: "Core".to_owned(),
        handle: "core".to_owned(),
        description: "Core team".to_owned(),
        lead_id: "22222222-2222-4222-8222-222222222221".to_owned(),
        member_ids: vec![
            "22222222-2222-4222-8222-222222222221".to_owned(),
            "22222222-2222-4222-8222-222222222222".to_owned(),
        ],
    }]
}

fn base_external() -> RawExternal {
    RawExternal {
        organizations: vec![RawExternalOrg {
            id: "44444444-4444-4444-8444-444444444441".to_owned(),
            name: "Partner".to_owned(),
        }],
        users: vec![RawExternalUser {
            id: "55555555-5555-4555-8555-555555555551".to_owned(),
            org_id: "44444444-4444-4444-8444-444444444441".to_owned(),
            name: "Partner Owner".to_owned(),
            email: "sam@partner.test".to_owned(),
            org_role: "owner".to_owned(),
            manager_id: None,
        }],
        contacts: vec![RawContact {
            requester_user_id: "22222222-2222-4222-8222-222222222221".to_owned(),
            recipient_user_id: "55555555-5555-4555-8555-555555555551".to_owned(),
            requester_row_id: "66666666-6666-4666-8666-666666666661".to_owned(),
            recipient_row_id: "66666666-6666-4666-8666-666666666662".to_owned(),
            status: "accepted".to_owned(),
        }],
    }
}

fn base_chat() -> RawChat {
    RawChat {
        conversations: vec![
            RawConversation {
                id: "77777777-7777-4777-8777-777777777771".to_owned(),
                kind: "channel".to_owned(),
                name: Some("General".to_owned()),
                description: "Company channel".to_owned(),
                created_by: "22222222-2222-4222-8222-222222222221".to_owned(),
                member_ids: vec![
                    "22222222-2222-4222-8222-222222222221".to_owned(),
                    "22222222-2222-4222-8222-222222222222".to_owned(),
                ],
                unread_by_user: std::collections::HashMap::from([(
                    "22222222-2222-4222-8222-222222222222".to_owned(),
                    1,
                )]),
            },
            RawConversation {
                id: "77777777-7777-4777-8777-777777777772".to_owned(),
                kind: "ext_dm".to_owned(),
                name: None,
                description: String::new(),
                created_by: "22222222-2222-4222-8222-222222222221".to_owned(),
                member_ids: vec![
                    "22222222-2222-4222-8222-222222222221".to_owned(),
                    "55555555-5555-4555-8555-555555555551".to_owned(),
                ],
                unread_by_user: std::collections::HashMap::new(),
            },
        ],
        messages: vec![RawMessage {
            id: "88888888-8888-4888-8888-888888888881".to_owned(),
            conversation_id: "77777777-7777-4777-8777-777777777771".to_owned(),
            sender_id: "22222222-2222-4222-8222-222222222221".to_owned(),
            body: "Hello\nworld\t!".to_owned(),
        }],
    }
}

fn assert_err_contains(res: Result<ValidatedFixtures, FixtureError>, file: &str, pointer: &str) {
    let err = res.unwrap_err().to_string();
    assert!(
        err.starts_with(&format!("{file} {pointer}:")),
        "expected '{file} {pointer}: ...', got '{err}'"
    );
}

#[test]
fn loads_real_web_fixtures() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../apps/web/src/demo/fixtures");
    let loaded = load(&dir).expect("real fixtures should validate");
    assert_eq!(loaded.orgs.len(), 2);
    assert_eq!(loaded.users.len(), 9);
    assert_eq!(loaded.teams.len(), 4);
    assert_eq!(loaded.contacts.len(), 1);
    assert_eq!(loaded.departments.len(), 8);
    assert_eq!(loaded.groups.len(), 3);
    assert_eq!(loaded.conversations.len(), 16);
    assert_eq!(loaded.messages.len(), 30);
}

#[test]
fn baseline_synthetic_fixtures_validate() {
    assert!(
        validate_raw(
            base_org(),
            base_users(),
            base_teams(),
            base_external(),
            base_chat()
        )
        .is_ok()
    );
}

#[test]
fn rejects_nil_invalid_and_duplicate_uuids_across_files() {
    let mut org = base_org();
    org.id = Uuid::nil().to_string();
    assert_err_contains(
        validate_raw(
            org,
            base_users(),
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "org.json",
        "/id",
    );

    let mut org = base_org();
    org.id = "not-a-uuid".to_owned();
    assert_err_contains(
        validate_raw(
            org,
            base_users(),
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "org.json",
        "/id",
    );

    let mut teams = base_teams();
    teams[0].id = base_users()[0].id.clone();
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            teams,
            base_external(),
            base_chat(),
        ),
        "teams.json",
        "/0/id",
    );

    let mut ext = base_external();
    ext.contacts[0].recipient_row_id = ext.contacts[0].requester_row_id.clone();
    assert_err_contains(
        validate_raw(base_org(), base_users(), base_teams(), ext, base_chat()),
        "external.json",
        "/contacts/0/recipientRowId",
    );
}

#[test]
fn rejects_missing_user_org_and_bad_owner_counts() {
    let mut ext = base_external();
    ext.users[0].org_id = "99999999-9999-4999-8999-999999999999".to_owned();
    assert_err_contains(
        validate_raw(base_org(), base_users(), base_teams(), ext, base_chat()),
        "external.json",
        "/users/0/orgId",
    );

    let mut users = base_users();
    users[0].org_role = "admin".to_owned();
    assert_err_contains(
        validate_raw(
            base_org(),
            users,
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "org.json",
        "/id",
    );

    let mut users = base_users();
    users[1].org_role = "owner".to_owned();
    assert_err_contains(
        validate_raw(
            base_org(),
            users,
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "org.json",
        "/id",
    );
}

#[test]
fn rejects_bad_roles_names_and_emails() {
    let mut users = base_users();
    users[1].org_role = "superadmin".to_owned();
    assert_err_contains(
        validate_raw(
            base_org(),
            users,
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "users.json",
        "/1/orgRole",
    );

    let mut users = base_users();
    users[1].name = "   ".to_owned();
    assert_err_contains(
        validate_raw(
            base_org(),
            users,
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "users.json",
        "/1/name",
    );

    let mut org = base_org();
    org.name = "Bad\nName".to_owned();
    assert_err_contains(
        validate_raw(
            org,
            base_users(),
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "org.json",
        "/name",
    );

    let mut users = base_users();
    users[1].email = "not-an-email".to_owned();
    assert_err_contains(
        validate_raw(
            base_org(),
            users,
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "users.json",
        "/1/email",
    );

    let mut ext = base_external();
    ext.users[0].email = "  OWNER@ACME.TEST ".to_owned();
    assert_err_contains(
        validate_raw(base_org(), base_users(), base_teams(), ext, base_chat()),
        "external.json",
        "/users/0/email",
    );
}

#[test]
fn rejects_invalid_manager_references_guests_and_cycles() {
    let mut users = base_users();
    users[1].manager_id = Some("99999999-9999-4999-8999-999999999999".to_owned());
    assert_err_contains(
        validate_raw(
            base_org(),
            users,
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "users.json",
        "/1/managerId",
    );

    // Manager in another org
    let mut users = base_users();
    users[1].manager_id = Some(base_external().users[0].id.clone());
    assert_err_contains(
        validate_raw(
            base_org(),
            users,
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "users.json",
        "/1/managerId",
    );

    // Manager is a guest
    let mut users = base_users();
    users[1].manager_id = Some(users[2].id.clone());
    assert_err_contains(
        validate_raw(
            base_org(),
            users,
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "users.json",
        "/1/managerId",
    );

    // Guest has a manager
    let mut users = base_users();
    users[2].manager_id = Some(users[0].id.clone());
    assert_err_contains(
        validate_raw(
            base_org(),
            users,
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "users.json",
        "/2/managerId",
    );

    // Self-manager
    let mut users = base_users();
    users[1].manager_id = Some(users[1].id.clone());
    assert_err_contains(
        validate_raw(
            base_org(),
            users,
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "users.json",
        "/1/managerId",
    );

    // Cycle: owner -> member -> owner
    let mut users = base_users();
    users[0].manager_id = Some(users[1].id.clone());
    assert_err_contains(
        validate_raw(
            base_org(),
            users,
            base_teams(),
            base_external(),
            base_chat(),
        ),
        "users.json",
        "/0/managerId",
    );
}

#[test]
fn rejects_invalid_teams_handles_lengths_and_members() {
    let mut teams = base_teams();
    teams[0].handle = "Bad_Handle".to_owned();
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            teams,
            base_external(),
            base_chat(),
        ),
        "teams.json",
        "/0/handle",
    );

    let mut teams = base_teams();
    let mut second = teams[0].clone();
    second.id = "33333333-3333-4333-8333-333333333332".to_owned();
    teams.push(second);
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            teams,
            base_external(),
            base_chat(),
        ),
        "teams.json",
        "/1/handle",
    );

    let mut teams = base_teams();
    teams[0].name = "x".repeat(121);
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            teams,
            base_external(),
            base_chat(),
        ),
        "teams.json",
        "/0/name",
    );

    let mut teams = base_teams();
    teams[0].description = "x".repeat(501);
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            teams,
            base_external(),
            base_chat(),
        ),
        "teams.json",
        "/0/description",
    );

    // Guest lead
    let mut teams = base_teams();
    teams[0].lead_id = base_users()[2].id.clone();
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            teams,
            base_external(),
            base_chat(),
        ),
        "teams.json",
        "/0/leadId",
    );

    // External org user in memberIds
    let mut teams = base_teams();
    teams[0].member_ids[1] = base_external().users[0].id.clone();
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            teams,
            base_external(),
            base_chat(),
        ),
        "teams.json",
        "/0/memberIds/1",
    );
}

#[test]
fn rejects_invalid_contacts() {
    let mut ext = base_external();
    ext.contacts[0].status = "pending".to_owned();
    assert_err_contains(
        validate_raw(base_org(), base_users(), base_teams(), ext, base_chat()),
        "external.json",
        "/contacts/0/status",
    );

    let mut ext = base_external();
    ext.contacts[0].recipient_user_id = ext.contacts[0].requester_user_id.clone();
    assert_err_contains(
        validate_raw(base_org(), base_users(), base_teams(), ext, base_chat()),
        "external.json",
        "/contacts/0/recipientUserId",
    );

    // Guest in contact
    let mut ext = base_external();
    ext.contacts[0].requester_user_id = base_users()[2].id.clone();
    assert_err_contains(
        validate_raw(base_org(), base_users(), base_teams(), ext, base_chat()),
        "external.json",
        "/contacts/0/requesterUserId",
    );

    // Same org in contact
    let mut ext = base_external();
    ext.contacts[0].recipient_user_id = base_users()[1].id.clone();
    assert_err_contains(
        validate_raw(base_org(), base_users(), base_teams(), ext, base_chat()),
        "external.json",
        "/contacts/0/recipientUserId",
    );
}

#[test]
fn rejects_invalid_chat_conversations_and_messages() {
    // Channel without name
    let mut chat = base_chat();
    chat.conversations[0].name = None;
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            base_teams(),
            base_external(),
            chat,
        ),
        "chat.json",
        "/conversations/0/name",
    );

    // DM with non-null name
    let mut chat = base_chat();
    chat.conversations[1].name = Some("Nope".to_owned());
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            base_teams(),
            base_external(),
            chat,
        ),
        "chat.json",
        "/conversations/1/name",
    );

    // Guest creating channel
    let mut chat = base_chat();
    chat.conversations[0].created_by = base_users()[2].id.clone();
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            base_teams(),
            base_external(),
            chat,
        ),
        "chat.json",
        "/conversations/0/createdBy",
    );

    // Unread key for non-member
    let mut chat = base_chat();
    chat.conversations[0]
        .unread_by_user
        .insert(base_users()[2].id.clone(), 1);
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            base_teams(),
            base_external(),
            chat,
        ),
        "chat.json",
        &format!("/conversations/0/unreadByUser/{}", base_users()[2].id),
    );

    // Negative unread count
    let mut chat = base_chat();
    chat.conversations[0]
        .unread_by_user
        .insert(base_users()[1].id.clone(), -1);
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            base_teams(),
            base_external(),
            chat,
        ),
        "chat.json",
        &format!("/conversations/0/unreadByUser/{}", base_users()[1].id),
    );

    // ext_dm without accepted contact
    let mut ext = base_external();
    ext.contacts.clear();
    assert_err_contains(
        validate_raw(base_org(), base_users(), base_teams(), ext, base_chat()),
        "chat.json",
        "/conversations/1/memberIds",
    );

    // Message sender not a member
    let mut chat = base_chat();
    chat.messages[0].sender_id = base_users()[2].id.clone();
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            base_teams(),
            base_external(),
            chat,
        ),
        "chat.json",
        "/messages/0/senderId",
    );

    // Message body with disallowed control char
    let mut chat = base_chat();
    chat.messages[0].body = "bad\u{0007}".to_owned();
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            base_teams(),
            base_external(),
            chat,
        ),
        "chat.json",
        "/messages/0/body",
    );
}

#[test]
fn rejects_a_guest_as_the_creator_of_a_dm() {
    // The guest DM rule needs a conversation the guest already shares; seed-dev prepares every
    // conversation before its one transaction, so a channel from the same run is not visible yet.
    let mut chat = base_chat();
    chat.conversations[0]
        .member_ids
        .push(base_users()[2].id.clone());
    chat.conversations.push(RawConversation {
        id: "77777777-7777-4777-8777-777777777773".to_owned(),
        kind: "dm".to_owned(),
        name: None,
        description: String::new(),
        created_by: base_users()[2].id.clone(),
        member_ids: vec![base_users()[2].id.clone(), base_users()[1].id.clone()],
        unread_by_user: std::collections::HashMap::new(),
    });
    assert_err_contains(
        validate_raw(
            base_org(),
            base_users(),
            base_teams(),
            base_external(),
            chat,
        ),
        "chat.json",
        "/conversations/2/createdBy",
    );
}

fn base_departments() -> Vec<RawDepartment> {
    vec![
        RawDepartment {
            id: "99999999-9999-4999-8999-999999999991".to_owned(),
            name: "HQ".to_owned(),
            parent_id: None,
            head_id: Some(base_users()[0].id.clone()),
        },
        RawDepartment {
            id: "99999999-9999-4999-8999-999999999992".to_owned(),
            name: "Eng".to_owned(),
            parent_id: Some("99999999-9999-4999-8999-999999999991".to_owned()),
            head_id: None,
        },
    ]
}

fn base_groups() -> Vec<RawGroup> {
    vec![RawGroup {
        id: "99999999-9999-4999-8999-999999999993".to_owned(),
        handle: "crew".to_owned(),
        name: "Crew".to_owned(),
        description: String::new(),
        member_ids: vec![base_users()[1].id.clone()],
    }]
}

fn validate_with_directory(
    users: Vec<RawUser>,
    departments: Vec<RawDepartment>,
    groups: Vec<RawGroup>,
) -> Result<ValidatedFixtures, FixtureError> {
    validate_all(
        base_org(),
        users,
        base_teams(),
        base_external(),
        base_chat(),
        departments,
        groups,
        Vec::new(),
    )
}

#[test]
fn baseline_directory_fixtures_validate() {
    let loaded = validate_with_directory(base_users(), base_departments(), base_groups())
        .expect("directory fixtures should validate");
    assert_eq!(loaded.departments.len(), 2);
    assert_eq!(loaded.groups.len(), 1);
}

#[test]
fn member_profile_fields_are_parsed() {
    let mut users = base_users();
    let member_id = Uuid::parse_str(&users[1].id).unwrap();
    users[1].role = Some("  Engineer  ".to_owned());
    users[1].department_id = Some("99999999-9999-4999-8999-999999999992".to_owned());
    users[1].time_zone = Some("UTC".to_owned());
    users[1].work_hours = Some(RawWorkingHours {
        days: vec![5, 1],
        start: "09:00".to_owned(),
        end: "24:00".to_owned(),
    });
    let loaded = validate_with_directory(users, base_departments(), base_groups()).unwrap();
    let member = loaded
        .users
        .iter()
        .find(|u| u.id == member_id)
        .expect("member fixture");
    let profile = member.profile.as_ref().expect("member has a profile");
    assert_eq!(profile.job_title, "Engineer");
    assert_eq!(
        profile.department_id,
        Some(Uuid::parse_str("99999999-9999-4999-8999-999999999992").unwrap())
    );
    assert_eq!(profile.time_zone.as_deref(), Some("UTC"));
    let wh = profile.work_hours.as_ref().expect("work hours");
    assert_eq!(wh.days, vec![5, 1]);
    assert_eq!(wh.start, "09:00");
    assert_eq!(wh.end, "24:00");
    let partner = loaded
        .users
        .iter()
        .find(|u| u.email_normalized == "sam@partner.test")
        .expect("external fixture");
    assert!(partner.profile.is_none(), "external users have no profile");
}

#[test]
fn guest_profile_keys_are_ignored() {
    let mut users = base_users();
    users[2].role = Some("External".to_owned());
    users[2].department_id = Some("00000000-0000-0000-0000-000000000001".to_owned());
    users[2].time_zone = Some("Mars/Olympus".to_owned());
    users[2].work_hours = Some(RawWorkingHours {
        days: vec![9],
        start: "bad".to_owned(),
        end: "worse".to_owned(),
    });
    let loaded = validate_with_directory(users, base_departments(), base_groups())
        .expect("guest profile keys must be ignored");
    let guest = &loaded.users[2];
    assert!(guest.profile.is_none(), "guests never get a profile");
}

#[test]
fn member_profile_unknown_department_is_rejected() {
    let mut users = base_users();
    users[1].department_id = Some("00000000-0000-0000-0000-0000000000ff".to_owned());
    assert_err_contains(
        validate_with_directory(users, base_departments(), base_groups()),
        "users.json",
        "/1/departmentId",
    );
}

#[test]
fn member_profile_validates_time_zone_and_work_hours() {
    let mut users = base_users();
    users[1].time_zone = Some("Mars/Olympus".to_owned());
    assert_err_contains(
        validate_with_directory(users, base_departments(), base_groups()),
        "users.json",
        "/1/timeZone",
    );

    let mut users = base_users();
    users[1].work_hours = Some(RawWorkingHours {
        days: vec![1, 1],
        start: "09:00".to_owned(),
        end: "17:00".to_owned(),
    });
    assert_err_contains(
        validate_with_directory(users, base_departments(), base_groups()),
        "users.json",
        "/1/workHours",
    );
}

#[test]
fn department_parent_must_come_before_the_child() {
    let mut departments = base_departments();
    departments.reverse();
    assert_err_contains(
        validate_with_directory(base_users(), departments, base_groups()),
        "departments.json",
        "/0/parentId",
    );
}

#[test]
fn department_sibling_names_must_be_unique() {
    let mut departments = base_departments();
    departments.push(RawDepartment {
        id: "99999999-9999-4999-8999-999999999994".to_owned(),
        name: "HQ".to_owned(),
        parent_id: None,
        head_id: None,
    });
    assert_err_contains(
        validate_with_directory(base_users(), departments, base_groups()),
        "departments.json",
        "/2/name",
    );
}

#[test]
fn department_head_cannot_be_a_guest() {
    let mut departments = base_departments();
    departments[0].head_id = Some(base_users()[2].id.clone());
    assert_err_contains(
        validate_with_directory(base_users(), departments, base_groups()),
        "departments.json",
        "/0/headId",
    );
}

#[test]
fn group_handles_must_be_unique_per_org() {
    let mut groups = base_groups();
    groups.push(RawGroup {
        id: "99999999-9999-4999-8999-999999999995".to_owned(),
        handle: "crew".to_owned(),
        name: "Crew Two".to_owned(),
        description: String::new(),
        member_ids: Vec::new(),
    });
    assert_err_contains(
        validate_with_directory(base_users(), base_departments(), groups),
        "user-groups.json",
        "/1/handle",
    );
}

fn real_fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../apps/web/src/demo/fixtures")
}

/// A throwaway copy of the demo fixtures, room photos included, that a test may edit.
fn fixture_copy(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "seed_dev_fixtures_{label}_{}",
        uuid::Uuid::now_v7().simple()
    ));
    std::fs::create_dir_all(dir.join("room-media")).unwrap();
    for entry in std::fs::read_dir(real_fixtures()).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() {
            std::fs::copy(entry.path(), dir.join(entry.file_name())).unwrap();
        }
    }
    for entry in std::fs::read_dir(real_fixtures().join("room-media")).unwrap() {
        let entry = entry.unwrap();
        std::fs::copy(entry.path(), dir.join("room-media").join(entry.file_name())).unwrap();
    }
    dir
}

/// Rewrites `room-media.json` in `dir` through `edit`.
fn edit_room_media(dir: &Path, edit: impl FnOnce(&mut serde_json::Value)) {
    let path = dir.join("room-media.json");
    let mut doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    edit(&mut doc);
    std::fs::write(&path, serde_json::to_string_pretty(&doc).unwrap()).unwrap();
}

#[test]
fn room_media_fixtures_validate_with_two_photos_per_room_in_order() {
    let validated = load(&real_fixtures()).expect("the demo fixtures are valid");
    assert_eq!(validated.room_media.len(), 8);
    let mut by_room: HashMap<Uuid, Vec<i32>> = HashMap::new();
    for item in &validated.room_media {
        by_room.entry(item.room_id).or_default().push(item.position);
    }
    assert_eq!(by_room.len(), 4);
    for positions in by_room.values() {
        assert_eq!(positions, &[0, 1]);
    }
}

#[test]
fn room_media_sha256_must_match_the_file_bytes() {
    let dir = fixture_copy("sha");
    edit_room_media(&dir, |doc| {
        doc["items"][0]["sha256"] = serde_json::json!("0".repeat(64))
    });
    let Err(err) = load(&dir) else {
        panic!("a digest that does not match the file is refused");
    };
    let message = err.to_string();
    assert!(message.contains("/items/0/sha256"), "{message}");
    assert!(
        message.contains("does not match the file bytes"),
        "{message}"
    );
}

#[test]
fn room_media_must_name_a_seeded_room() {
    let dir = fixture_copy("room");
    edit_room_media(&dir, |doc| {
        doc["items"][0]["roomId"] = serde_json::json!("99999999-9999-4999-8999-999999999999");
    });
    let Err(err) = load(&dir) else {
        panic!("a photo for an unseeded room is refused");
    };
    let message = err.to_string();
    assert!(message.contains("/items/0/roomId"), "{message}");
    assert!(message.contains("not a seeded meeting room"), "{message}");
}

#[test]
fn room_media_without_calendar_json_loads_no_photos_and_counts_the_skip() {
    let dir = fixture_copy("nocalendar");
    std::fs::remove_file(dir.join("calendar.json")).unwrap();
    let validated = load(&dir).expect("photos are skipped, not refused, without calendar.json");
    assert!(validated.calendar.is_none());
    assert!(validated.room_media.is_empty());
    assert_eq!(validated.room_media_requested, 8);
}
