//! W2-10 archive rules that need the database: the orphaned rule behind unarchive, and the automatic
//! archive when the last member leaves. Uses the parent module's fixture (`super::Fixture`).

use achilles_auth::OrgRole;
use achilles_message::{CreateChannelInput, MessageError};
use sqlx::Row;

use super::{Fixture, caller};

async fn set_deactivated(f: &Fixture, user_id: uuid::Uuid, deactivated: bool) {
    sqlx::query(
        "UPDATE org_members SET deactivated_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE user_id = $1",
    )
    .bind(user_id)
    .bind(deactivated)
    .execute(&f.db.pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn unarchive_is_refused_while_only_guests_and_deactivated_members_remain() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Orphan Org").await;
    let owner = f.create_user(org_id, "owner", "Owner").await;
    let admin = f.create_user(org_id, "admin", "Org Admin").await;
    let member = f.create_user(org_id, "member", "Member").await;
    let guest = f.create_user(org_id, "guest", "Guest").await;

    let owner_caller = caller(org_id, owner, OrgRole::Owner);
    let admin_caller = caller(org_id, admin, OrgRole::Admin);
    let channel = f
        .service
        .create_channel(
            &owner_caller,
            CreateChannelInput {
                name: "orphan".to_owned(),
                description: String::new(),
                member_ids: vec![member.to_string(), guest.to_string()],
            },
        )
        .await
        .unwrap();

    // An org admin who is not on the roster archives the group.
    f.service
        .archive_conversation(&admin_caller, channel.id)
        .await
        .unwrap();

    // The owner and the member are deactivated: only the guest is left on the roster.
    set_deactivated(&f, owner, true).await;
    set_deactivated(&f, member, true).await;
    let refused = f
        .service
        .unarchive_conversation(&admin_caller, channel.id)
        .await;
    assert!(
        matches!(refused, Err(MessageError::Conflict(_))),
        "an orphaned group must not unarchive, got {refused:?}"
    );
    let still =
        sqlx::query("SELECT archived_at IS NOT NULL AS archived FROM conversations WHERE id = $1")
            .bind(channel.id)
            .fetch_one(&f.db.pool)
            .await
            .unwrap();
    assert!(still.try_get::<bool, _>("archived").unwrap());

    // A reactivated member is eligible again, so the group can come back.
    set_deactivated(&f, member, false).await;
    f.service
        .unarchive_conversation(&admin_caller, channel.id)
        .await
        .unwrap();

    f.finish().await;
}

#[tokio::test]
async fn the_last_member_leaving_archives_the_group_as_the_system() {
    let f = Fixture::new().await;
    let org_id = f.create_org("Empty Org").await;
    let lead = f.create_user(org_id, "member", "Lead").await;
    let lead_caller = caller(org_id, lead, OrgRole::Member);
    let channel = f
        .service
        .create_channel(
            &lead_caller,
            CreateChannelInput {
                name: "alone".to_owned(),
                description: String::new(),
                member_ids: Vec::new(),
            },
        )
        .await
        .unwrap();

    f.service
        .leave_conversation(&lead_caller, channel.id)
        .await
        .unwrap();

    let row = sqlx::query(
        "SELECT archived_at IS NOT NULL AS archived, archived_by FROM conversations WHERE id = $1",
    )
    .bind(channel.id)
    .fetch_one(&f.db.pool)
    .await
    .unwrap();
    assert!(row.try_get::<bool, _>("archived").unwrap());
    assert_eq!(
        row.try_get::<Option<uuid::Uuid>, _>("archived_by").unwrap(),
        None
    );

    let audit = sqlx::query(
        "SELECT actor_type, actor_id, metadata->>'reason' AS reason FROM audit_logs \
         WHERE action = 'conversation.archived' AND object_id = $1",
    )
    .bind(channel.id)
    .fetch_all(&f.db.pool)
    .await
    .unwrap();
    assert_eq!(audit.len(), 1);
    assert_eq!(
        audit[0].try_get::<String, _>("actor_type").unwrap(),
        "system"
    );
    assert_eq!(
        audit[0]
            .try_get::<Option<uuid::Uuid>, _>("actor_id")
            .unwrap(),
        None
    );
    assert_eq!(
        audit[0].try_get::<String, _>("reason").unwrap(),
        "last_member_left"
    );

    f.finish().await;
}
