#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Comments on a deck against PostgreSQL: a write that waits behind a revoke, and an anchor of
//! the other kind of asset, which writes no row. Needs `--features pg-tests`.

#[allow(dead_code, reason = "the Docs tests' database, not every helper of it")]
#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[allow(dead_code, reason = "the Docs tests' world, not every helper of it")]
#[path = "doc_comments_pg/support.rs"]
mod support;

use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::asset_kind::AssetKind;
use achilles_core::idempotency::IdempotencyHeader;
use achilles_docs::comments::{
    Anchor, CreateThreadInput, DocsCommentsService, SlideAnchor, ThreadAnchor,
};
use achilles_perm::PgPermissionService;
use achilles_workspace::{WorkspaceCaller, WorkspaceHooks, WorkspaceService};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgConnection;
use support::{Person, World, call, error_code, id_of, thread_body, threads_uri};
use uuid::Uuid;

async fn deck(world: &World) -> Uuid {
    let body = json!({ "kind": "slide", "title": "Launch review" });
    let uri = "/v1/workspace/assets".to_owned();
    let request = call(&world.owner, "POST", uri, Some(body));
    id_of(&world.ok(request, StatusCode::CREATED).await)
}

fn slide_threads_uri(asset: Uuid) -> String {
    format!("/v1/slides/{asset}/comment-threads")
}

fn slide_body() -> Value {
    json!({ "anchor": { "pageId": "s1", "elementId": "title" }, "body": "Please check this" })
}

async fn exec(conn: &mut PgConnection, sql: &'static str, ids: &[Uuid]) {
    let mut query = sqlx::query(sql);
    for id in ids {
        query = query.bind(*id);
    }
    query.execute(conn).await.unwrap();
}

/// The locks and rows of a grant delete: the asset row `FOR UPDATE`, then the tuple and the grant.
async fn delete_grant(writer: &mut PgConnection, asset: Uuid, user: Uuid) {
    let lock = "SELECT id FROM workspace_assets WHERE id = $1 FOR UPDATE";
    exec(writer, lock, &[asset]).await;
    let tuple = "DELETE FROM permission_tuples \
                 WHERE object_type = 'asset' AND object_id = $1 AND subject_id = $2";
    exec(writer, tuple, &[asset, user]).await;
    let grant = "DELETE FROM workspace_asset_grants WHERE asset_id = $1 AND subject_id = $2";
    exec(writer, grant, &[asset, user]).await;
}

/// The owner's deck with one thread, and a member who may comment on it.
struct Shared {
    world: World,
    member: Person,
    deck: Uuid,
    thread: Uuid,
}

async fn shared() -> Shared {
    let world = World::new().await;
    let member = world.member("mira@acme.test").await;
    let deck = deck(&world).await;
    world.grant(deck, "mira@acme.test", "commenter").await;
    let request = call(
        &world.owner,
        "POST",
        slide_threads_uri(deck),
        Some(slide_body()),
    );
    let thread = id_of(&world.ok(request, StatusCode::CREATED).await);
    Shared {
        world,
        member,
        deck,
        thread,
    }
}

#[tokio::test]
async fn a_write_on_a_deck_that_waits_for_a_grant_delete_is_not_found_and_writes_nothing() {
    for reply in [false, true] {
        let s = shared().await;
        let (uri, body) = if reply {
            let uri = format!("{}/{}/comments", slide_threads_uri(s.deck), s.thread);
            (uri, json!({ "body": "Agreed" }))
        } else {
            (slide_threads_uri(s.deck), slide_body())
        };
        let mut writer = s.world.writer().await;
        delete_grant(&mut writer, s.deck, s.member.id).await;

        let request = call(&s.member, "POST", uri, Some(body));
        let (status, answer) = s.world.behind(writer, request).await;

        assert_eq!(status, StatusCode::NOT_FOUND, "reply {reply}: {answer}");
        assert_eq!(error_code(&answer), "not_found");
        assert_eq!(s.world.threads_of(s.deck).await, 1);
        assert_eq!(s.world.comments_of(s.deck).await, 1);
        s.world.finish().await;
    }
}

/// The member does `method` to their own thread while their grant is being deleted, so the revoke
/// is the only thing that can refuse them.
async fn refused_behind_a_grant_delete(
    method: &'static str,
    rest: fn(Uuid, Uuid) -> String,
    body: Option<Value>,
) {
    let s = shared().await;
    let uri = slide_threads_uri(s.deck);
    let request = call(&s.member, "POST", uri, Some(slide_body()));
    let thread = s.world.ok(request, StatusCode::CREATED).await;
    let rest = rest(id_of(&thread), id_of(&thread["rootComment"]));
    let uri = format!("/v1/slides/{}/{rest}", s.deck);
    let mut writer = s.world.writer().await;
    delete_grant(&mut writer, s.deck, s.member.id).await;

    let request = call(&s.member, method, uri, body);
    let (status, answer) = s.world.behind(writer, request).await;

    assert_eq!(status, StatusCode::NOT_FOUND, "{answer}");
    assert_eq!(error_code(&answer), "not_found");
    assert_eq!(s.world.threads_of(s.deck).await, 2);
    assert_eq!(s.world.comments_of(s.deck).await, 2);
    let resolved = "SELECT count(*) FROM doc_comment_threads \
                    WHERE asset_id = $1 AND resolved_at IS NOT NULL";
    assert_eq!(s.world.count(resolved, s.deck).await, 0);
    let edited = "SELECT count(*) FROM doc_comments \
                  WHERE asset_id = $1 AND (edited_at IS NOT NULL OR body <> 'Please check this')";
    assert_eq!(s.world.count(edited, s.deck).await, 0);
    assert!(s.world.payloads("doc.comment_deleted").await.is_empty());
    s.world.finish().await;
}

#[tokio::test]
async fn a_resolve_on_a_deck_that_waits_for_a_grant_delete_is_not_found_and_changes_nothing() {
    let path = |thread, _| format!("comment-threads/{thread}");
    refused_behind_a_grant_delete("PATCH", path, Some(json!({ "isResolved": true }))).await;
}

#[tokio::test]
async fn an_edit_on_a_deck_that_waits_for_a_grant_delete_is_not_found_and_changes_nothing() {
    let path = |_, root| format!("comments/{root}");
    refused_behind_a_grant_delete("PATCH", path, Some(json!({ "body": "Edited" }))).await;
}

#[tokio::test]
async fn a_delete_on_a_deck_that_waits_for_a_grant_delete_is_not_found_and_deletes_nothing() {
    let path = |_, root| format!("comments/{root}");
    refused_behind_a_grant_delete("DELETE", path, None).await;
}

fn text_anchor() -> ThreadAnchor {
    let end = "AAEAAA==".to_owned();
    ThreadAnchor::Text {
        range: Anchor {
            start: end.clone(),
            end,
        },
        generation: 1,
        quoted_text: "launch".to_owned(),
    }
}

fn slide_anchor() -> ThreadAnchor {
    ThreadAnchor::Slide {
        object: SlideAnchor {
            page_id: "s1".to_owned(),
            element_id: None,
        },
        quoted_text: None,
    }
}

/// One create straight on the service, told `kind`, as the owner.
async fn create(world: &World, kind: AssetKind, asset: Uuid, anchor: ThreadAnchor) -> bool {
    let perm: Arc<dyn achilles_perm::PermissionService> =
        Arc::new(PgPermissionService::new(world.db.pool.clone()));
    let workspace = WorkspaceService::new(
        world.db.pool.clone(),
        Arc::clone(&perm),
        WorkspaceHooks::default(),
    );
    let service = DocsCommentsService::new(world.db.pool.clone(), perm, workspace, kind);
    let caller = WorkspaceCaller {
        user_id: world.owner.id,
        org_id: world.org_id,
        role: OrgRole::Owner,
        request_id: None,
    };
    let input = CreateThreadInput {
        anchor,
        body: "Please check this".to_owned(),
        mention_user_ids: None,
    };
    service
        .create_thread(&caller, asset, input, IdempotencyHeader::Absent)
        .await
        .is_ok()
}

#[tokio::test]
async fn an_anchor_of_the_other_kind_of_asset_writes_no_row() {
    let world = World::new().await;
    let doc = world.doc(None).await;
    let deck = deck(&world).await;

    // The routes: each refuses the other's asset.
    for (uri, body) in [
        (slide_threads_uri(doc), slide_body()),
        (threads_uri(deck), thread_body(&[])),
    ] {
        let request = call(&world.owner, "POST", uri, Some(body));
        let (status, answer) = world.send(request).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{answer}");
    }
    // The one place that writes a thread: whatever kind it was told, the locked asset's kind
    // decides which form of anchor it takes.
    for (kind, asset, anchor) in [
        (AssetKind::Doc, doc, slide_anchor()),
        (AssetKind::Slide, doc, slide_anchor()),
        (AssetKind::Slide, deck, text_anchor()),
        (AssetKind::Doc, deck, text_anchor()),
    ] {
        let what = format!("{kind:?} {anchor:?}");
        assert!(!create(&world, kind, asset, anchor).await, "{what}");
    }
    for asset in [doc, deck] {
        assert_eq!(world.threads_of(asset).await, 0);
        assert_eq!(world.comments_of(asset).await, 0);
    }

    // The same calls with the form that fits do write, so the refusals above mean something.
    assert!(create(&world, AssetKind::Doc, doc, text_anchor()).await);
    assert!(create(&world, AssetKind::Slide, deck, slide_anchor()).await);
    assert_eq!(world.threads_of(doc).await, 1);
    assert_eq!(world.threads_of(deck).await, 1);
    world.finish().await;
}
