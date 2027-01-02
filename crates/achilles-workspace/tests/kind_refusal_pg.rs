#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The closed kinds: a create, copy or restore the hooks refuse answers after the access
//! answers (404, then 403) and before the title, the quota and the copy hook are judged.
//! Needs `--features pg-tests` and `TEST_DATABASE_URL`.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_auth::org_tuples::org_role_tuples;
use achilles_core::asset_kind::AssetKind;
use achilles_crdt::CrdtDuplicateHook;
use achilles_perm::{OrgId, PermissionService, PgPermissionService, PgTupleWriter};
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::grants::AssetRole;
use achilles_workspace::assets::{CreateAssetInput, CreateGrant, GrantTarget};
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::files::DriveDuplicateHook;
use achilles_workspace::spaces::{CreateSpace, DefaultAccess, SpaceVisibility};
use achilles_workspace::{WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::PgPool;
use uuid::Uuid;

const CLOSED: [AssetKind; 3] = [AssetKind::Doc, AssetKind::Sheet, AssetKind::Slide];

fn open_service(pool: PgPool) -> WorkspaceService {
    service(
        pool,
        WorkspaceHooks::builder()
            .with_duplicate_hook(Arc::new(CrdtDuplicateHook::default()))
            .with_duplicate_hook(Arc::new(DriveDuplicateHook))
            .build()
            .unwrap(),
    )
}

fn closed_service(pool: PgPool) -> WorkspaceService {
    service(
        pool,
        WorkspaceHooks::builder()
            .with_closed_kinds(CLOSED)
            .with_duplicate_hook(Arc::new(CrdtDuplicateHook::default()))
            .with_duplicate_hook(Arc::new(DriveDuplicateHook))
            .build()
            .unwrap(),
    )
}

fn service(pool: PgPool, hooks: WorkspaceHooks) -> WorkspaceService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    WorkspaceService::new(pool, perm, hooks)
}

async fn write_org_tuples(pool: &PgPool, org: Uuid, user: Uuid, role: OrgRole) {
    let tuples = org_role_tuples(org, user, role).unwrap();
    if tuples.is_empty() {
        return;
    }
    let ctx = AuditContext {
        actor: Actor::system(),
        request_id: None,
    };
    let mut tx = pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, OrgId::new(org).unwrap(), &ctx, &tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Kind Refusal Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

/// One person of `org` with `role`: `(id, email)`.
async fn person(pool: &PgPool, org: Uuid, role: OrgRole) -> (Uuid, String) {
    let user = Uuid::now_v7();
    let email = format!("{}@kind-refusal.test", user.simple());
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Kind Refusal Person', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO user_emails (id, user_id, email, email_normalized, is_primary) \
         VALUES ($1, $2, $3, $4, true)",
    )
    .bind(Uuid::now_v7())
    .bind(user)
    .bind(&email)
    .bind(&email)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(user)
        .bind(role.as_str())
        .execute(pool)
        .await
        .unwrap();
    write_org_tuples(pool, org, user, role).await;
    (user, email)
}

fn caller(user: Uuid, org: Uuid, role: OrgRole) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: user,
        org_id: org,
        role,
        request_id: None,
    }
}

fn names_kind(err: &WorkspaceError) -> bool {
    matches!(err, WorkspaceError::Invalid(fields) if fields.iter().any(|f| f.field == "/kind"))
}

/// What a refusal must not change: the org's asset count, the source's Trash stamp and
/// the storage ledger row.
async fn org_snapshot(
    pool: &PgPool,
    org: Uuid,
    asset: Uuid,
) -> (i64, Option<String>, (i64, i64, i64)) {
    let assets: i64 = sqlx::query_scalar("SELECT count(*) FROM workspace_assets WHERE org_id = $1")
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap();
    let trashed: Option<String> =
        sqlx::query_scalar("SELECT trashed_at::text FROM workspace_assets WHERE id = $1")
            .bind(asset)
            .fetch_one(pool)
            .await
            .unwrap();
    let ledger: Option<(i64, i64, i64)> = sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes, reserved_bytes \
         FROM workspace_org_storage WHERE org_id = $1",
    )
    .bind(org)
    .fetch_optional(pool)
    .await
    .unwrap();
    (assets, trashed, ledger.unwrap_or((0, 0, 0)))
}

#[tokio::test]
async fn a_closed_kind_create_names_kind_even_with_an_empty_title() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = org(&pool).await;
    let (owner, _) = person(&pool, org, OrgRole::Owner).await;
    let me = caller(owner, org, OrgRole::Owner);
    let closed = closed_service(pool.clone());
    let open = open_service(pool.clone());

    for kind in CLOSED {
        let err = closed
            .create_asset(
                &me,
                CreateAssetInput {
                    kind,
                    title: "Plan".to_owned(),
                    space_id: None,
                },
            )
            .await
            .unwrap_err();
        assert!(names_kind(&err), "{}: {err:?}", kind.as_str());
        let err = closed
            .create_asset(
                &me,
                CreateAssetInput {
                    kind,
                    title: "   ".to_owned(),
                    space_id: None,
                },
            )
            .await
            .unwrap_err();
        assert!(names_kind(&err), "{} empty title: {err:?}", kind.as_str());
    }
    // Controls: an open kind creates under the closing hooks, and a closed kind under open ones.
    closed
        .create_asset(
            &me,
            CreateAssetInput {
                kind: AssetKind::Base,
                title: "Plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();
    open.create_asset(
        &me,
        CreateAssetInput {
            kind: AssetKind::Doc,
            title: "Plan".to_owned(),
            space_id: None,
        },
    )
    .await
    .unwrap();
    db.finish().await;
}

#[tokio::test]
async fn a_closed_kind_create_keeps_space_not_found_and_permission_denied() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = org(&pool).await;
    let (owner, _) = person(&pool, org, OrgRole::Owner).await;
    let (member, _) = person(&pool, org, OrgRole::Member).await;
    let me = caller(owner, org, OrgRole::Owner);
    let member_caller = caller(member, org, OrgRole::Member);
    let open = open_service(pool.clone());
    let closed = closed_service(pool.clone());

    let hidden = open
        .create_space(
            &me,
            CreateSpace {
                name: "Hidden".to_owned(),
                description: None,
                visibility: SpaceVisibility::Private,
                default_access: Some(DefaultAccess::Edit),
                team_id: None,
                icon: None,
                manager_ids: vec![owner],
                member_ids: vec![],
            },
        )
        .await
        .unwrap();
    let view_only = open
        .create_space(
            &me,
            CreateSpace {
                name: "Read only".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: Some(DefaultAccess::View),
                team_id: None,
                icon: None,
                manager_ids: vec![owner],
                member_ids: vec![],
            },
        )
        .await
        .unwrap();

    for kind in CLOSED {
        let err = closed
            .create_asset(
                &member_caller,
                CreateAssetInput {
                    kind,
                    title: "Plan".to_owned(),
                    space_id: Some(hidden.id),
                },
            )
            .await
            .unwrap_err();
        assert!(
            matches!(err, WorkspaceError::NotFound),
            "{} hidden: {err:?}",
            kind.as_str()
        );
        let err = closed
            .create_asset(
                &member_caller,
                CreateAssetInput {
                    kind,
                    title: "Plan".to_owned(),
                    space_id: Some(view_only.id),
                },
            )
            .await
            .unwrap_err();
        assert!(
            matches!(err, WorkspaceError::PermissionDenied),
            "{} view only: {err:?}",
            kind.as_str()
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn a_closed_kind_duplicate_refuses_after_the_access_answers_and_before_the_title() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = org(&pool).await;
    let (owner, _) = person(&pool, org, OrgRole::Owner).await;
    let (member, member_email) = person(&pool, org, OrgRole::Member).await;
    let (outsider, _) = person(&pool, org, OrgRole::Member).await;
    let (guest, guest_email) = person(&pool, org, OrgRole::Guest).await;
    let me = caller(owner, org, OrgRole::Owner);
    let member_caller = caller(member, org, OrgRole::Member);
    let outsider_caller = caller(outsider, org, OrgRole::Member);
    let guest_caller = caller(guest, org, OrgRole::Guest);
    let open = open_service(pool.clone());
    let closed = closed_service(pool.clone());

    let space = open
        .create_space(
            &me,
            CreateSpace {
                name: "Editable".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: Some(DefaultAccess::Edit),
                team_id: None,
                icon: None,
                manager_ids: vec![owner],
                member_ids: vec![],
            },
        )
        .await
        .unwrap();

    for kind in CLOSED {
        let source = open
            .create_asset(
                &me,
                CreateAssetInput {
                    kind,
                    title: "Plan".to_owned(),
                    space_id: None,
                },
            )
            .await
            .unwrap()
            .id;
        open.create_grant(
            &me,
            source,
            CreateGrant {
                target: GrantTarget::Email(member_email.clone()),
                role: AssetRole::Viewer,
                notify: false,
            },
        )
        .await
        .unwrap();
        open.create_grant(
            &me,
            source,
            CreateGrant {
                target: GrantTarget::Email(guest_email.clone()),
                role: AssetRole::Viewer,
                notify: false,
            },
        )
        .await
        .unwrap();

        let before = org_snapshot(&pool, org, source).await;
        let err = closed.duplicate_asset(&me, source, None).await.unwrap_err();
        assert!(
            matches!(err, WorkspaceError::KindClosed),
            "{} owner: {err:?}",
            kind.as_str()
        );
        let err = closed
            .duplicate_asset(&member_caller, source, None)
            .await
            .unwrap_err();
        assert!(
            matches!(err, WorkspaceError::KindClosed),
            "{} viewer: {err:?}",
            kind.as_str()
        );
        // The refusal wins over the title check.
        let err = closed
            .duplicate_asset(&me, source, Some("   ".to_owned()))
            .await
            .unwrap_err();
        assert!(
            matches!(err, WorkspaceError::KindClosed),
            "{} bad title: {err:?}",
            kind.as_str()
        );
        let err = closed
            .duplicate_asset(&outsider_caller, source, None)
            .await
            .unwrap_err();
        assert!(
            matches!(err, WorkspaceError::NotFound),
            "{} outsider: {err:?}",
            kind.as_str()
        );
        let err = closed
            .duplicate_asset(&guest_caller, source, None)
            .await
            .unwrap_err();
        assert!(
            matches!(err, WorkspaceError::PermissionDenied),
            "{} guest: {err:?}",
            kind.as_str()
        );
        assert_eq!(
            org_snapshot(&pool, org, source).await,
            before,
            "{} refused duplicates changed nothing",
            kind.as_str()
        );

        let in_space = open
            .create_asset(
                &me,
                CreateAssetInput {
                    kind,
                    title: "Space plan".to_owned(),
                    space_id: Some(space.id),
                },
            )
            .await
            .unwrap()
            .id;
        let err = closed
            .duplicate_asset(&member_caller, in_space, None)
            .await
            .unwrap_err();
        assert!(
            matches!(err, WorkspaceError::KindClosed),
            "{} space editor: {err:?}",
            kind.as_str()
        );

        open.trash_asset(&me, source).await.unwrap();
        let before = org_snapshot(&pool, org, source).await;
        let err = closed.duplicate_asset(&me, source, None).await.unwrap_err();
        assert!(
            matches!(err, WorkspaceError::AssetTrashed),
            "{} trashed: {err:?}",
            kind.as_str()
        );
        assert_eq!(
            org_snapshot(&pool, org, source).await,
            before,
            "{} refused duplicate of a trashed asset changed nothing",
            kind.as_str()
        );
    }
    db.finish().await;
}

#[tokio::test]
async fn a_closed_kind_restore_refuses_after_permission_denied_and_not_found() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = org(&pool).await;
    let (owner, _) = person(&pool, org, OrgRole::Owner).await;
    let (member, member_email) = person(&pool, org, OrgRole::Member).await;
    let (outsider, _) = person(&pool, org, OrgRole::Member).await;
    let me = caller(owner, org, OrgRole::Owner);
    let member_caller = caller(member, org, OrgRole::Member);
    let outsider_caller = caller(outsider, org, OrgRole::Member);
    let open = open_service(pool.clone());
    let closed = closed_service(pool.clone());

    for kind in CLOSED {
        let source = open
            .create_asset(
                &me,
                CreateAssetInput {
                    kind,
                    title: "Plan".to_owned(),
                    space_id: None,
                },
            )
            .await
            .unwrap()
            .id;
        open.create_grant(
            &me,
            source,
            CreateGrant {
                target: GrantTarget::Email(member_email.clone()),
                role: AssetRole::Viewer,
                notify: false,
            },
        )
        .await
        .unwrap();
        open.trash_asset(&me, source).await.unwrap();
        let before = org_snapshot(&pool, org, source).await;

        let err = closed.restore_asset(&me, source).await.unwrap_err();
        assert!(
            matches!(err, WorkspaceError::KindClosed),
            "{} owner: {err:?}",
            kind.as_str()
        );
        let still_trashed: bool =
            sqlx::query_scalar("SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE id = $1")
                .bind(source)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(still_trashed, "{} stays in Trash", kind.as_str());

        let err = closed
            .restore_asset(&outsider_caller, source)
            .await
            .unwrap_err();
        assert!(
            matches!(err, WorkspaceError::NotFound),
            "{} outsider: {err:?}",
            kind.as_str()
        );
        let err = closed
            .restore_asset(&member_caller, source)
            .await
            .unwrap_err();
        assert!(
            matches!(err, WorkspaceError::PermissionDenied),
            "{} viewer: {err:?}",
            kind.as_str()
        );
        assert_eq!(
            org_snapshot(&pool, org, source).await,
            before,
            "{} refused restores changed nothing",
            kind.as_str()
        );
    }
    // Control: an open kind restores under the closing hooks.
    let base = closed
        .create_asset(
            &me,
            CreateAssetInput {
                kind: AssetKind::Base,
                title: "Plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap()
        .id;
    closed.trash_asset(&me, base).await.unwrap();
    closed.restore_asset(&me, base).await.unwrap();
    db.finish().await;
}

#[tokio::test]
async fn a_guest_owner_restore_into_a_gone_space_is_permission_denied_not_refused() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let org = org(&pool).await;
    let (owner, _) = person(&pool, org, OrgRole::Owner).await;
    let (guest, _) = person(&pool, org, OrgRole::Guest).await;
    let me = caller(owner, org, OrgRole::Owner);
    let guest_caller = caller(guest, org, OrgRole::Guest);
    let open = open_service(pool.clone());
    let closed = closed_service(pool.clone());

    let space = open
        .create_space(
            &me,
            CreateSpace {
                name: "Editable".to_owned(),
                description: None,
                visibility: SpaceVisibility::Company,
                default_access: Some(DefaultAccess::Edit),
                team_id: None,
                icon: None,
                manager_ids: vec![owner],
                member_ids: vec![],
            },
        )
        .await
        .unwrap();
    // A guest holds no Space membership; direct tuples give the guest viewer and
    // editor on the Space, as a share of the Space would.
    let guest_tuples = ["viewer", "editor"]
        .into_iter()
        .map(|relation| achilles_perm::Tuple {
            object: achilles_perm::ObjectRef::new(
                achilles_perm::ObjectType::new("space").unwrap(),
                space.id,
            )
            .unwrap(),
            relation: achilles_perm::Relation::new(relation).unwrap(),
            subject: achilles_perm::TupleSubject::Subject(
                achilles_perm::Subject::new(achilles_perm::SubjectType::Guest, guest).unwrap(),
            ),
        })
        .collect::<Vec<_>>();
    let ctx = AuditContext {
        actor: Actor::system(),
        request_id: None,
    };
    let mut tx = pool.begin().await.unwrap();
    PgTupleWriter::write(&mut tx, OrgId::new(org).unwrap(), &ctx, &guest_tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let source = open
        .create_asset(
            &guest_caller,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Plan".to_owned(),
                space_id: Some(space.id),
            },
        )
        .await
        .unwrap()
        .id;
    open.trash_asset(&guest_caller, source).await.unwrap();

    // The Space row goes as a later deletion leaves it; the tuples stay.
    let mut conn = pool.acquire().await.unwrap();
    sqlx::query("SET session_replication_role = replica")
        .execute(&mut *conn)
        .await
        .unwrap();
    sqlx::query("DELETE FROM workspace_spaces WHERE org_id = $1 AND id = $2")
        .bind(org)
        .bind(space.id)
        .execute(&mut *conn)
        .await
        .unwrap();
    sqlx::query("SET session_replication_role = DEFAULT")
        .execute(&mut *conn)
        .await
        .unwrap();
    drop(conn);

    let before = org_snapshot(&pool, org, source).await;
    let err = closed
        .restore_asset(&guest_caller, source)
        .await
        .unwrap_err();
    assert!(
        matches!(err, WorkspaceError::PermissionDenied),
        "guest owner into a gone Space: {err:?}"
    );
    assert_eq!(org_snapshot(&pool, org, source).await, before);
    db.finish().await;
}
