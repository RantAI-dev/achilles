//! A5 guest isolation, A6 trash gate, A7 move tuples and grant cells, and A8 duplicate with the
//! registered hooks (plan section 8). Every mutation goes through the service or the one grant
//! writer, so each test checks what the caller sees and what the tuples hold afterwards.
//! Written by the lead before the build; do not edit to make a test pass.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use achilles_auth::OrgRole;
use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{AssetDuplicate, BoxFuture, StorageHookError};
use achilles_perm::BoxFuture as PermBoxFuture;
use achilles_workspace::assets::{
    AssetRole, AssetView, CreateAssetInput, GrantSubject, set_principal_role,
};
use achilles_workspace::hooks::{
    AssetCreateGuard, AssetCreateRefusal, AssetCreateRequest, AssetCreateSource,
};
use achilles_workspace::lists::View;
use achilles_workspace::spaces::SpaceVisibility;
use achilles_workspace::{WorkspaceContext, WorkspaceError, WorkspaceHooks};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::support::{Env, Person, create_space, new_space, query, view_space};

/// A My Drive document created by `caller`.
async fn create_doc(env: &Env, caller: &Person, title: &str, space_id: Option<Uuid>) -> AssetView {
    env.ws
        .create_asset(
            &env.caller(caller),
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: title.to_owned(),
                space_id,
            },
        )
        .await
        .unwrap()
}

/// Sets `subject`'s direct grant on `asset` through the one grant writer, in its own transaction.
async fn grant(
    env: &Env,
    caller: &Person,
    asset: Uuid,
    subject: GrantSubject,
    role: Option<AssetRole>,
) -> Result<(), WorkspaceError> {
    let caller = env.caller(caller);
    let hooks = WorkspaceHooks::default();
    let ctx = WorkspaceContext::new(&caller, env.perm.as_ref(), &hooks);
    let mut tx = env.pool().begin().await.unwrap();
    let result = set_principal_role(&mut tx, &ctx, asset, subject, role).await;
    if result.is_ok() {
        tx.commit().await.unwrap();
    } else {
        tx.rollback().await.unwrap();
    }
    result
}

/// Rows of `permission_tuples` for `asset` with `relation`, held by user `subject`.
async fn asset_tuples(pool: &PgPool, org: Uuid, asset: Uuid, relation: &str, subject: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'asset' AND object_id = $2 AND relation = $3 AND subject_id = $4",
    )
    .bind(org)
    .bind(asset)
    .bind(relation)
    .bind(subject)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Rows of `workspace_asset_grants` for `asset`.
async fn grant_rows(pool: &PgPool, asset: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM workspace_asset_grants WHERE asset_id = $1")
        .bind(asset)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a5_a_guest_sees_only_a_direct_grant_and_cannot_move_it() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let guest = env.person(OrgRole::Guest).await;
    let destination = create_space(
        &env,
        &owner,
        new_space("Company handbook", SpaceVisibility::Company),
    )
    .await;
    let doc = create_doc(&env, &owner, "Q3 plan", None).await;

    grant(
        &env,
        &owner,
        doc.id,
        GrantSubject::Guest(guest.id),
        Some(AssetRole::Viewer),
    )
    .await
    .unwrap();

    let page = env
        .ws
        .list_assets(&env.caller(&guest), &query(View::SharedWithMe), None)
        .await
        .unwrap();
    let shared = page
        .data
        .iter()
        .find(|asset| asset.id == doc.id)
        .expect("the guest sees the granted asset in shared-with-me");
    assert!(
        shared.space.is_none(),
        "a My Drive asset names no Space to a guest"
    );

    let spaces = env
        .ws
        .list_spaces(&env.caller(&guest), None, None, None)
        .await
        .unwrap();
    assert!(spaces.data.is_empty(), "a guest lists no Spaces");
    assert!(
        matches!(
            env.ws.get_settings(&env.caller(&guest)).await,
            Err(WorkspaceError::PermissionDenied)
        ),
        "a guest cannot read workspace settings"
    );
    assert!(
        matches!(
            env.ws
                .move_asset(&env.caller(&guest), doc.id, Some(destination.id))
                .await,
            Err(WorkspaceError::PermissionDenied)
        ),
        "a guest cannot move an asset they do not own"
    );
    env.finish().await;
}

#[tokio::test]
async fn a5_a_guest_page_boundary_in_a_private_space_names_no_space() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let guest = env.person(OrgRole::Guest).await;
    let mut private = new_space("Leadership budget", SpaceVisibility::Private);
    private.manager_ids = vec![owner.id];
    let leadership = create_space(&env, &owner, private).await;
    let in_private = create_doc(&env, &owner, "Hiring plan", Some(leadership.id)).await;
    let in_drive = create_doc(&env, &owner, "Notes", None).await;
    for asset in [in_private.id, in_drive.id] {
        grant(
            &env,
            &owner,
            asset,
            GrantSubject::Guest(guest.id),
            Some(AssetRole::Viewer),
        )
        .await
        .unwrap();
    }

    let mut shared_by_space = query(View::SharedWithMe);
    shared_by_space.sort = achilles_workspace::lists::AssetSort {
        key: achilles_workspace::lists::AssetSortKey::Space,
        descending: false,
    };
    shared_by_space.limit = 1;
    let first = env
        .ws
        .list_assets(&env.caller(&guest), &shared_by_space, None)
        .await
        .unwrap();
    let cursor = first
        .next_cursor
        .expect("two shared assets and a page of one leave a cursor");
    let decoded: serde_json::Value =
        achilles_workspace::lists::cursor::decode_payload(&cursor).unwrap();
    assert!(
        !decoded.to_string().contains("Leadership budget"),
        "the cursor names no Space the guest cannot see"
    );
    env.finish().await;
}

#[tokio::test]
async fn a6_set_principal_role_refuses_a_trashed_asset_and_the_owner_as_subject() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let member = env.person(OrgRole::Member).await;
    let trashed = create_doc(&env, &owner, "Old draft", None).await;
    sqlx::query(
        "UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' WHERE id = $1",
    )
    .bind(trashed.id)
    .execute(env.pool())
    .await
    .unwrap();

    let result = grant(
        &env,
        &owner,
        trashed.id,
        GrantSubject::User(member.id),
        Some(AssetRole::Viewer),
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::AssetTrashed)),
        "a trashed asset refuses a grant"
    );
    assert_eq!(
        grant_rows(env.pool(), trashed.id).await,
        0,
        "the refused grant wrote nothing"
    );

    let live = create_doc(&env, &owner, "Roadmap", None).await;
    let result = grant(
        &env,
        &owner,
        live.id,
        GrantSubject::User(owner.id),
        Some(AssetRole::Editor),
    )
    .await;
    assert!(
        matches!(result, Err(WorkspaceError::Conflict(_))),
        "the owner cannot be granted their own asset"
    );
    env.finish().await;
}

#[tokio::test]
async fn a7_a_move_leaves_exactly_one_parent_and_the_owner_editor_only_in_my_drive() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let space = create_space(
        &env,
        &owner,
        new_space("Engineering", SpaceVisibility::Company),
    )
    .await;
    let doc = create_doc(&env, &owner, "Architecture", None).await;
    let org = env.org;

    assert_eq!(
        asset_tuples(env.pool(), org, doc.id, "editor", owner.id).await,
        1
    );
    assert_eq!(
        asset_tuples(env.pool(), org, doc.id, "parent", space.id).await,
        0
    );

    env.ws
        .move_asset(&env.caller(&owner), doc.id, Some(space.id))
        .await
        .unwrap();
    assert_eq!(
        asset_tuples(env.pool(), org, doc.id, "editor", owner.id).await,
        0,
        "a Space asset has no owner editor tuple"
    );
    assert_eq!(
        asset_tuples(env.pool(), org, doc.id, "parent", space.id).await,
        1,
        "one parent tuple after a move"
    );

    env.ws
        .move_asset(&env.caller(&owner), doc.id, None)
        .await
        .unwrap();
    assert_eq!(
        asset_tuples(env.pool(), org, doc.id, "editor", owner.id).await,
        1,
        "moving back restores the owner editor tuple"
    );
    assert_eq!(
        asset_tuples(env.pool(), org, doc.id, "parent", space.id).await,
        0,
        "moving back drops the parent tuple"
    );
    env.finish().await;
}

#[tokio::test]
async fn a7_grant_cells_a_guest_with_an_editor_grant_cannot_move_and_an_editor_can() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let guest = env.person(OrgRole::Guest).await;
    let member = env.person(OrgRole::Member).await;
    let mut editable = new_space("Shared drafts", SpaceVisibility::Company);
    editable.default_access = Some(achilles_workspace::spaces::DefaultAccess::Edit);
    let old_space = create_space(&env, &owner, editable.clone()).await;
    let mut editable_again = new_space("Archive", SpaceVisibility::Company);
    editable_again.default_access = Some(achilles_workspace::spaces::DefaultAccess::Edit);
    let new_space_row = create_space(&env, &owner, editable_again).await;

    let doc = create_doc(&env, &owner, "Spec", Some(old_space.id)).await;
    grant(
        &env,
        &owner,
        doc.id,
        GrantSubject::Guest(guest.id),
        Some(AssetRole::Editor),
    )
    .await
    .unwrap();
    assert!(
        matches!(
            env.ws
                .move_asset(&env.caller(&guest), doc.id, Some(new_space_row.id))
                .await,
            Err(WorkspaceError::PermissionDenied)
        ),
        "a guest moves only assets they own, whatever their grant"
    );

    // A non-guest editor of both Spaces may move an asset they do not own.
    assert!(
        env.ws
            .move_asset(&env.caller(&member), doc.id, Some(new_space_row.id))
            .await
            .is_ok(),
        "an editor of both Spaces moves a Space asset they do not own"
    );
    env.finish().await;
}

/// Records each duplicate it sees: the new row's id, and whether that row was visible on the
/// hook's own connection (the same transaction as the duplicate).
#[derive(Default)]
struct SeenDuplicate {
    new_asset_id: Uuid,
    visible: bool,
}

struct RecordingDuplicateHook {
    seen: Arc<Mutex<Vec<SeenDuplicate>>>,
}

impl achilles_core::workspace_hooks::AssetDuplicateHook<PgConnection> for RecordingDuplicateHook {
    fn name(&self) -> &'static str {
        "test.record"
    }

    fn handles(&self, kind: AssetKind) -> bool {
        matches!(kind, AssetKind::Doc)
    }

    fn duplicate<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        dup: &'a AssetDuplicate,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move {
            let visible: i64 =
                sqlx::query_scalar("SELECT count(*) FROM workspace_assets WHERE id = $1")
                    .bind(dup.new_asset_id)
                    .fetch_one(&mut *conn)
                    .await
                    .unwrap();
            self.seen.lock().unwrap().push(SeenDuplicate {
                new_asset_id: dup.new_asset_id,
                visible: visible == 1,
            });
            Ok(())
        })
    }
}

/// Refuses every duplicate, so the transaction rolls back.
struct FailingDuplicateHook;

impl achilles_core::workspace_hooks::AssetDuplicateHook<PgConnection> for FailingDuplicateHook {
    fn name(&self) -> &'static str {
        "test.fail"
    }

    fn handles(&self, kind: AssetKind) -> bool {
        matches!(kind, AssetKind::Doc)
    }

    fn duplicate<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _dup: &'a AssetDuplicate,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async {
            Err(StorageHookError {
                hook: "test.fail",
                message: "boom".to_owned(),
                is_retryable: false,
            })
        })
    }
}

/// Records each create it judges and refuses a New create while `refuse_new` is set.
struct RecordingGuard {
    refuse_new: AtomicBool,
    seen: Arc<Mutex<Vec<AssetCreateSource>>>,
}

impl AssetCreateGuard for RecordingGuard {
    fn check<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        req: &'a AssetCreateRequest<'a>,
    ) -> PermBoxFuture<'a, Result<Result<(), AssetCreateRefusal>, StorageHookError>> {
        Box::pin(async move {
            self.seen.lock().unwrap().push(req.source.clone());
            let refuse = matches!(req.source, AssetCreateSource::New)
                && self.refuse_new.load(Ordering::SeqCst);
            Ok(if refuse {
                Err(AssetCreateRefusal::StorageLimitReached)
            } else {
                Ok(())
            })
        })
    }
}

#[tokio::test]
async fn a8_duplicate_without_a_registered_hook_is_a_conflict() {
    let env = Env::new().await;
    let owner = env.person(OrgRole::Owner).await;
    let doc = create_doc(&env, &owner, "Minutes", None).await;
    let result = env
        .ws
        .duplicate_asset(&env.caller(&owner), doc.id, None)
        .await;
    assert!(
        matches!(result, Err(WorkspaceError::Conflict(_))),
        "no duplicate hook means conflict"
    );
    env.finish().await;
}

#[tokio::test]
async fn a8_the_hook_sees_the_new_row_in_the_duplicate_transaction_and_the_copy_is_the_callers() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let hooks = WorkspaceHooks::builder()
        .with_duplicate_hook(Arc::new(RecordingDuplicateHook { seen: seen.clone() }))
        .build()
        .unwrap();
    let env = Env::with_hooks(hooks).await;
    let owner = env.person(OrgRole::Owner).await;
    let member = env.person(OrgRole::Member).await;
    let doc = create_doc(&env, &owner, "Playbook", None).await;
    grant(
        &env,
        &owner,
        doc.id,
        GrantSubject::User(member.id),
        Some(AssetRole::Viewer),
    )
    .await
    .unwrap();

    let copy = env
        .ws
        .duplicate_asset(
            &env.caller(&member),
            doc.id,
            Some("Playbook copy".to_owned()),
        )
        .await
        .unwrap();

    // Copy what the test needs out of the lock: a guard must not live across an await.
    let (seen_asset_id, seen_visible) = {
        let records = seen.lock().unwrap();
        let record = records.first().expect("the hook ran once");
        (record.new_asset_id, record.visible)
    };
    assert_eq!(seen_asset_id, copy.id);
    assert!(
        seen_visible,
        "the hook sees the new row in its own transaction"
    );
    assert_eq!(
        copy.access.role.as_str(),
        "owner",
        "the duplicate is owned by the caller"
    );
    assert_eq!(
        grant_rows(env.pool(), copy.id).await,
        0,
        "grants are not copied"
    );
    env.finish().await;
}

#[tokio::test]
async fn a8_a_failing_hook_leaves_no_row_and_no_tuple() {
    let hooks = WorkspaceHooks::builder()
        .with_duplicate_hook(Arc::new(FailingDuplicateHook))
        .build()
        .unwrap();
    let env = Env::with_hooks(hooks).await;
    let owner = env.person(OrgRole::Owner).await;
    let doc = create_doc(&env, &owner, "Budget", None).await;
    let rows_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_assets WHERE org_id = $1")
            .bind(env.org)
            .fetch_one(env.pool())
            .await
            .unwrap();
    let tuples_before: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM permission_tuples WHERE org_id = $1 AND object_type = 'asset'",
    )
    .bind(env.org)
    .fetch_one(env.pool())
    .await
    .unwrap();

    let result = env
        .ws
        .duplicate_asset(&env.caller(&owner), doc.id, None)
        .await;
    assert!(
        matches!(result, Err(WorkspaceError::Hook(_))),
        "a hook error fails the duplicate"
    );

    let rows_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_assets WHERE org_id = $1")
            .bind(env.org)
            .fetch_one(env.pool())
            .await
            .unwrap();
    let tuples_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM permission_tuples WHERE org_id = $1 AND object_type = 'asset'",
    )
    .bind(env.org)
    .fetch_one(env.pool())
    .await
    .unwrap();
    assert_eq!(
        rows_after, rows_before,
        "the rolled-back duplicate left no row"
    );
    assert_eq!(
        tuples_after, tuples_before,
        "the rolled-back duplicate left no tuple"
    );
    env.finish().await;
}

#[tokio::test]
async fn a8_the_duplicate_lands_in_the_source_space_for_an_editor_and_in_my_drive_otherwise() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let hooks = WorkspaceHooks::builder()
        .with_duplicate_hook(Arc::new(RecordingDuplicateHook { seen: seen.clone() }))
        .build()
        .unwrap();
    let env = Env::with_hooks(hooks).await;
    let owner = env.person(OrgRole::Owner).await;
    let editor = env.person(OrgRole::Member).await;
    let guest = env.person(OrgRole::Guest).await;
    let mut editable = new_space("Product", SpaceVisibility::Company);
    editable.default_access = Some(achilles_workspace::spaces::DefaultAccess::Edit);
    let product = create_space(&env, &owner, editable).await;
    let doc = create_doc(&env, &owner, "Launch notes", Some(product.id)).await;
    grant(
        &env,
        &owner,
        doc.id,
        GrantSubject::Guest(guest.id),
        Some(AssetRole::Viewer),
    )
    .await
    .unwrap();

    let in_space = env
        .ws
        .duplicate_asset(&env.caller(&editor), doc.id, None)
        .await
        .unwrap();
    assert_eq!(
        in_space.space.as_ref().map(|space| space.id),
        Some(product.id)
    );

    // A guest keeps no copy of someone else's asset: refused, no hook call, no new row.
    let count = "SELECT count(*) FROM workspace_assets WHERE org_id = $1";
    let rows_before: i64 = sqlx::query_scalar(count)
        .bind(env.org)
        .fetch_one(env.pool())
        .await
        .unwrap();
    let refused = env
        .ws
        .duplicate_asset(&env.caller(&guest), doc.id, None)
        .await;
    assert!(
        matches!(refused, Err(WorkspaceError::PermissionDenied)),
        "a guest viewer is refused: {refused:?}"
    );
    let rows_after: i64 = sqlx::query_scalar(count)
        .bind(env.org)
        .fetch_one(env.pool())
        .await
        .unwrap();
    assert_eq!(rows_after, rows_before, "the refusal adds no asset");
    assert_eq!(seen.lock().unwrap().len(), 1, "the refusal runs no hook");

    let handbook = create_space(&env, &owner, view_space("Handbook")).await;
    let page = create_doc(&env, &owner, "Handbook page", Some(handbook.id)).await;
    let in_drive = env
        .ws
        .duplicate_asset(&env.caller(&editor), page.id, None)
        .await
        .unwrap();
    assert!(
        in_drive.space.is_none(),
        "a viewer's copy lands in their My Drive"
    );
    assert_eq!(
        seen.lock().unwrap().len(),
        2,
        "each duplicate ran the hook once"
    );
    env.finish().await;
}

#[tokio::test]
async fn a8_the_create_guard_refuses_a_new_asset_and_judges_a_duplicate_with_its_source() {
    let guard_seen = Arc::new(Mutex::new(Vec::new()));
    let guard = Arc::new(RecordingGuard {
        refuse_new: AtomicBool::new(false),
        seen: guard_seen.clone(),
    });
    let dup_seen = Arc::new(Mutex::new(Vec::new()));
    let hooks = WorkspaceHooks::builder()
        .with_asset_create_guard(guard.clone())
        .with_duplicate_hook(Arc::new(RecordingDuplicateHook { seen: dup_seen }))
        .build()
        .unwrap();
    let env = Env::with_hooks(hooks).await;
    let owner = env.person(OrgRole::Owner).await;
    let doc = create_doc(&env, &owner, "Template", None).await;

    guard.refuse_new.store(true, Ordering::SeqCst);
    let refused = env
        .ws
        .create_asset(
            &env.caller(&owner),
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Blocked".to_owned(),
                space_id: None,
            },
        )
        .await;
    assert!(
        matches!(refused, Err(WorkspaceError::CreateRefused(_))),
        "a guard refusal of a New create is a refused create (409 conflict over HTTP)"
    );

    let copy = env
        .ws
        .duplicate_asset(&env.caller(&owner), doc.id, None)
        .await
        .unwrap();
    assert_ne!(copy.id, doc.id);
    // Judge inside the lock, then assert outside it: no guard may live across an await.
    let judged_with_source = {
        let sources = guard_seen.lock().unwrap();
        sources.iter().any(|source| {
            matches!(
                source,
                AssetCreateSource::Duplicate { source_asset_id } if *source_asset_id == doc.id
            )
        })
    };
    assert!(
        judged_with_source,
        "the guard judges the duplicate with its source"
    );
    env.finish().await;
}
