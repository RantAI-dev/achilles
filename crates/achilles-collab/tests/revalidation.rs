#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance tests of the member revalidation: the interval rule, the four recheck scopes, and the
//! registry's disconnect and shutdown (W4-3 PR B, plan items 17 and 18). Written before the build;
//! do not edit to make a test pass.

mod support;

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RecheckScope;
use achilles_collab::protocol::TAG_ROLE;
use achilles_collab::transport::DocOutbound;
use support::{Client, GENERATION, Harness, Next, Peer, WAIT};
use uuid::Uuid;

/// Just past one revalidation interval, so the interval's check has run.
fn past_interval() -> Duration {
    CollabConfig::default().revalidate_interval + Duration::from_millis(1)
}

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

#[tokio::test(start_paused = true)]
async fn an_editor_downgraded_to_viewer_is_closed_4403_at_the_interval() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    h.access.set_role(h.asset, ada.user_id, DocRole::Viewer);
    tokio::time::advance(past_interval()).await;
    client.expect_close(4403).await;
}

#[tokio::test(start_paused = true)]
async fn a_viewer_who_stays_a_viewer_stays_connected_through_the_interval() {
    let h = Harness::new();
    let vic = h.member(DocRole::Viewer, "Vic");
    let ada = h.member(DocRole::Editor, "Ada");
    let mut vic_client = joined(&h, &vic).await;
    let mut ada_client = joined(&h, &ada).await;
    tokio::time::advance(past_interval()).await;
    ada_client.update(GENERATION, Peer::new(1).paragraph("hello vic"));
    ada_client.expect_ack().await;
    vic_client.expect_update().await;
}

#[tokio::test(start_paused = true)]
async fn a_member_whose_access_is_removed_is_closed_4403_at_the_interval() {
    let h = Harness::new();
    let ada = h.member(DocRole::Commenter, "Ada");
    let mut client = joined(&h, &ada).await;
    h.access.revoke(h.asset, ada.user_id);
    tokio::time::advance(past_interval()).await;
    client.expect_close(4403).await;
}

#[tokio::test(start_paused = true)]
async fn an_access_check_that_cannot_answer_keeps_the_member_connected() {
    let h = Harness::new();
    let vic = h.member(DocRole::Viewer, "Vic");
    let ada = h.member(DocRole::Editor, "Ada");
    let mut vic_client = joined(&h, &vic).await;
    let mut ada_client = joined(&h, &ada).await;
    h.access.set_unavailable(true);
    tokio::time::advance(past_interval()).await;
    h.access.set_unavailable(false);
    ada_client.update(GENERATION, Peer::new(1).paragraph("still on"));
    ada_client.expect_ack().await;
    vic_client.expect_update().await;
}

#[tokio::test(start_paused = true)]
async fn a_viewer_upgraded_to_editor_and_then_downgraded_is_closed_4403() {
    let h = Harness::new();
    let vic = h.member(DocRole::Viewer, "Vic");
    let mut client = joined(&h, &vic).await;
    h.access.set_role(h.asset, vic.user_id, DocRole::Editor);
    tokio::time::advance(past_interval()).await;
    match client.next(WAIT).await {
        Next::Message(DocOutbound::Binary(bytes)) => {
            assert_eq!(bytes[..], [TAG_ROLE, 2], "the member is told its new role");
        }
        other => panic!("expected the ROLE frame, got {other:?}"),
    }
    client.update(GENERATION, Peer::new(7).paragraph("an editor now"));
    assert_eq!(client.expect_ack().await, 1, "the upgrade took effect");
    h.access.set_role(h.asset, vic.user_id, DocRole::Viewer);
    tokio::time::advance(past_interval()).await;
    client.expect_close(4403).await;
}

#[tokio::test(start_paused = true)]
async fn recheck_of_an_asset_applies_the_rule_at_once() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    h.access.set_role(h.asset, ada.user_id, DocRole::Viewer);
    h.manager
        .recheck(RecheckScope::Asset { asset_id: h.asset })
        .await;
    client.expect_close(4403).await;
}

#[tokio::test(start_paused = true)]
async fn recheck_of_an_asset_and_user_touches_only_that_user_on_that_asset() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    h.access.revoke(h.asset, ada.user_id);
    h.manager
        .recheck(RecheckScope::AssetUser {
            asset_id: h.asset,
            user_id: ada.user_id,
        })
        .await;
    ada_client.expect_close(4403).await;
    bob_client.expect_quiet(Duration::from_secs(1)).await;
}

#[tokio::test(start_paused = true)]
async fn recheck_of_an_organization_and_user_covers_that_user_in_every_asset_of_the_org() {
    let h = Harness::new();
    let second_asset = h.new_asset();
    let ada = h.member(DocRole::Editor, "Ada");
    h.access.grant(second_asset, &ada, DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_first_client = joined(&h, &ada).await;
    let mut ada_second_client = h.open_on(&ada, second_asset);
    ada_second_client.expect_sync().await;
    let mut bob_client = joined(&h, &bob).await;
    h.access.revoke(h.asset, ada.user_id);
    h.access.revoke(second_asset, ada.user_id);
    h.manager
        .recheck(RecheckScope::OrgUser {
            org_id: h.org,
            user_id: ada.user_id,
        })
        .await;
    ada_first_client.expect_close(4403).await;
    ada_second_client.expect_close(4403).await;
    bob_client.expect_quiet(Duration::from_secs(1)).await;
}

#[tokio::test(start_paused = true)]
async fn recheck_of_an_organization_covers_its_members_and_not_another_organizations() {
    let h = Harness::new();
    let second_asset = h.new_asset();
    let other_org = Uuid::now_v7();
    let third_asset = h.new_asset();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member_on(second_asset, h.org, DocRole::Editor, "Bob");
    let grace = h.member_on(third_asset, other_org, DocRole::Editor, "Grace");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = h.open_on(&bob, second_asset);
    bob_client.expect_sync().await;
    let mut grace_client = h.open_on(&grace, third_asset);
    grace_client.expect_sync().await;
    h.access.revoke(h.asset, ada.user_id);
    h.access.revoke(second_asset, bob.user_id);
    h.access.revoke(third_asset, grace.user_id);
    h.manager.recheck(RecheckScope::Org { org_id: h.org }).await;
    ada_client.expect_close(4403).await;
    bob_client.expect_close(4403).await;
    grace_client.expect_quiet(Duration::from_secs(1)).await;
}

#[tokio::test(start_paused = true)]
async fn a_user_disconnected_in_the_registry_is_closed_4401() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    h.registry.disconnect_user(ada.user_id, None);
    client.expect_close(4401).await;
}

#[tokio::test(start_paused = true)]
async fn the_registry_shutting_down_closes_a_joined_member_1001() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    let registry = Arc::clone(&h.registry);
    tokio::spawn(async move { registry.shutdown(Duration::from_secs(60)).await });
    client.expect_close(1001).await;
}
