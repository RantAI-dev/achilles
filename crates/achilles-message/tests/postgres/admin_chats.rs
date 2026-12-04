//! W2-11 admin Chats rules that need the database: the admin list's orphaned filter and the unarchive
//! check both read the one eligible-member fragment, so they must agree on the same rows; and the list's
//! keyset cursor. Uses the parent module's fixture (`super::Fixture`).

use achilles_auth::OrgRole;
use achilles_message::{AdminChatState, CreateChannelInput, MessageError, parse_admin_chat_query};

use super::{Fixture, caller};

async fn deactivate(f: &Fixture, user_id: uuid::Uuid) {
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE user_id = $1")
        .bind(user_id)
        .execute(&f.db.pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn the_admin_orphaned_filter_and_the_unarchive_check_agree_on_the_same_rows() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Fragment Org").await;
    let owner = f.create_user(org_id, "owner", "Owner").await;
    let admin = f.create_user(org_id, "admin", "Org Admin").await;
    let member = f.create_user(org_id, "member", "Member").await;

    let owner_caller = caller(org_id, owner, OrgRole::Owner);
    let admin_caller = caller(org_id, admin, OrgRole::Admin);
    // Created by the admin, who stays eligible, so this channel always has an eligible member.
    let fine = f
        .service
        .create_channel(
            &admin_caller,
            CreateChannelInput {
                name: "fine".to_owned(),
                description: String::new(),
                member_ids: vec![member.to_string()],
                is_external: false,
            },
        )
        .await
        .unwrap();
    let orphan = f
        .service
        .create_channel(
            &owner_caller,
            CreateChannelInput {
                name: "orphan".to_owned(),
                description: String::new(),
                member_ids: vec![member.to_string()],
                is_external: false,
            },
        )
        .await
        .unwrap();
    f.service
        .archive_conversation(&admin_caller, fine.id)
        .await
        .unwrap();
    f.service
        .archive_conversation(&admin_caller, orphan.id)
        .await
        .unwrap();

    // The owner and the only other member are deactivated: `orphan` has no eligible member left.
    deactivate(&f, owner).await;
    deactivate(&f, member).await;

    let orphaned = f
        .service
        .list_admin_conversations(
            &admin_caller,
            parse_admin_chat_query(Some("orphaned"), None, None).unwrap(),
        )
        .await
        .unwrap();
    let orphaned_ids: Vec<_> = orphaned.data.iter().map(|row| row.id).collect();
    assert_eq!(orphaned_ids, vec![orphan.id]);
    assert!(orphaned.data[0].is_orphaned);
    assert_eq!(orphaned.data[0].state, AdminChatState::Orphaned);

    let archived = f
        .service
        .list_admin_conversations(
            &admin_caller,
            parse_admin_chat_query(Some("archived"), None, None).unwrap(),
        )
        .await
        .unwrap();
    let flags: Vec<(uuid::Uuid, bool)> = archived
        .data
        .iter()
        .map(|row| (row.id, row.is_orphaned))
        .collect();
    assert!(
        flags.contains(&(fine.id, false)),
        "fine is not orphaned: {flags:?}"
    );
    assert!(
        flags.contains(&(orphan.id, true)),
        "orphan is orphaned: {flags:?}"
    );

    // The unarchive rule reads the same fragment: refused for the orphan, allowed for the other.
    let refused = f
        .service
        .unarchive_conversation(&admin_caller, orphan.id)
        .await;
    assert!(
        matches!(refused, Err(MessageError::Conflict(_))),
        "the orphaned group must not unarchive, got {refused:?}"
    );
    f.service
        .unarchive_conversation(&admin_caller, fine.id)
        .await
        .unwrap();

    f.finish().await;
}

#[tokio::test]
async fn the_admin_list_pages_by_keyset_and_walks_every_archived_row_once() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Paging Org").await;
    let admin = f.create_user(org_id, "admin", "Org Admin").await;
    let admin_caller = caller(org_id, admin, OrgRole::Admin);

    let mut made = Vec::new();
    for name in ["one", "two", "three"] {
        let channel = f
            .service
            .create_channel(
                &admin_caller,
                CreateChannelInput {
                    name: name.to_owned(),
                    description: String::new(),
                    member_ids: Vec::new(),
                    is_external: false,
                },
            )
            .await
            .unwrap();
        f.service
            .archive_conversation(&admin_caller, channel.id)
            .await
            .unwrap();
        made.push(channel.id);
    }

    let first = f
        .service
        .list_admin_conversations(
            &admin_caller,
            parse_admin_chat_query(Some("archived"), Some("2"), None).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(first.data.len(), 2);
    let cursor = first.next_cursor.clone().expect("a second page");

    let second = f
        .service
        .list_admin_conversations(
            &admin_caller,
            parse_admin_chat_query(Some("archived"), Some("2"), Some(&cursor)).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(second.data.len(), 1);
    assert_eq!(second.next_cursor, None);

    let mut walked: Vec<_> = first
        .data
        .iter()
        .chain(second.data.iter())
        .map(|row| row.id)
        .collect();
    walked.sort();
    let mut expected = made.clone();
    expected.sort();
    assert_eq!(
        walked, expected,
        "every archived channel appears exactly once"
    );

    f.finish().await;
}
