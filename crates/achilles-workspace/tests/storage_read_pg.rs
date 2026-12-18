#![cfg(feature = "pg-tests")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The org storage read (`WorkspaceService::get_storage`) and the `fileSummary` on asset
//! views, against PostgreSQL. Each test fails without the rule it names: a fresh org reads
//! zeros and creates no ledger row, used bytes sum the ledger plus every contributor, a
//! guest is refused, the read takes no lock on the ledger row, and list rows carry the
//! joined file summary with `currentVersion` still null.

#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{BoxFuture, StorageHookError, StorageQuotaContributor};
use achilles_perm::{PermissionService, PgPermissionService};
use achilles_workspace::WorkspaceError;
use achilles_workspace::assets::CreateAssetInput;
use achilles_workspace::caller::WorkspaceCaller;
use achilles_workspace::lists::{AssetListQuery, AssetSort, View};
use achilles_workspace::storage::WorkspaceStorage;
use achilles_workspace::{WorkspaceHooks, WorkspaceService};
use pg::TestDb;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

const LIMIT: u64 = 1_000_000;

fn service(pool: PgPool, contributor_bytes: u64) -> WorkspaceService {
    let perm: Arc<dyn PermissionService> = Arc::new(PgPermissionService::new(pool.clone()));
    let mut builder = WorkspaceHooks::builder()
        .with_storage_quota_bytes(LIMIT)
        .with_reservation_releaser(Arc::new(
            achilles_workspace::storage::PgUploadReservationReleaser,
        ));
    if contributor_bytes > 0 {
        builder = builder.with_quota_contributor(Arc::new(FixedContributor(contributor_bytes)));
    }
    WorkspaceService::new(pool, perm, builder.build().unwrap())
}

struct FixedContributor(u64);

impl StorageQuotaContributor<PgConnection> for FixedContributor {
    fn name(&self) -> &'static str {
        "fixed"
    }

    fn used_bytes<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
    ) -> BoxFuture<'a, Result<u64, StorageHookError>> {
        Box::pin(async move { Ok(self.0) })
    }
}

async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Storage Read Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn person(pool: &PgPool, org: Uuid, role: &str) -> Uuid {
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Reader', 'test-hash', 'active')",
    )
    .bind(user)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)")
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(user)
        .bind(role)
        .execute(pool)
        .await
        .unwrap();
    user
}

fn caller(user: Uuid, org: Uuid, role: OrgRole) -> WorkspaceCaller {
    WorkspaceCaller {
        user_id: user,
        org_id: org,
        role,
        request_id: None,
    }
}

async fn seed_ledger(pool: &PgPool, org: Uuid, active: i64, trashed: i64, reserved: i64) {
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, active_blob_bytes, trashed_blob_bytes, reserved_bytes) \
         VALUES ($1, $2, $3, $4) \
         ON CONFLICT (org_id) DO UPDATE SET active_blob_bytes = EXCLUDED.active_blob_bytes, \
         trashed_blob_bytes = EXCLUDED.trashed_blob_bytes, reserved_bytes = EXCLUDED.reserved_bytes",
    )
    .bind(org)
    .bind(active)
    .bind(trashed)
    .bind(reserved)
    .execute(pool)
    .await
    .unwrap();
}

async fn ledger_row_exists(pool: &PgPool, org: Uuid) -> bool {
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_org_storage WHERE org_id = $1")
            .bind(org)
            .fetch_one(pool)
            .await
            .unwrap();
    count == 1
}

async fn ready_blob(pool: &PgPool, org: Uuid, by: Uuid, size: i64, content_type: &str) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, \
          detected_type, expires_at, uploaded_at) \
         VALUES ($1, $2, $3, $4, $5, 'photo.jpg', $6, 'ready', $7, $8, \
          now() + interval '1 hour', now())",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(size)
    .bind(content_type)
    .bind(by)
    .bind(format!("blobs/{org}/{id}"))
    .bind(Some(content_type))
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn reservation(pool: &PgPool, org: Uuid, blob: Uuid, size: i64) {
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, $3, now() + interval '1 hour')",
    )
    .bind(org)
    .bind(blob)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, $2) \
         ON CONFLICT (org_id) DO UPDATE \
         SET reserved_bytes = workspace_org_storage.reserved_bytes + EXCLUDED.reserved_bytes",
    )
    .bind(org)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn fresh_org_reads_zeros_and_the_configured_limit_without_creating_a_row() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    let member = person(pool, org, "member").await;
    let svc = service(pool.clone(), 0);

    let storage = svc
        .get_storage(&caller(member, org, OrgRole::Member))
        .await
        .unwrap();

    assert_eq!(
        storage,
        WorkspaceStorage {
            used_bytes: 0,
            active_bytes: 0,
            trash_bytes: 0,
            limit_bytes: LIMIT,
        }
    );
    assert!(
        !ledger_row_exists(pool, org).await,
        "a storage read must not insert the ledger row"
    );
    db.finish().await;
}

#[tokio::test]
async fn used_bytes_sum_active_trash_reserved_and_contributors() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    let member = person(pool, org, "member").await;
    seed_ledger(pool, org, 100, 40, 17).await;
    let svc = service(pool.clone(), 1_000);

    let storage = svc
        .get_storage(&caller(member, org, OrgRole::Member))
        .await
        .unwrap();

    assert_eq!(
        storage,
        WorkspaceStorage {
            used_bytes: 100 + 40 + 17 + 1_000,
            active_bytes: 100,
            trash_bytes: 40,
            limit_bytes: LIMIT,
        }
    );
    db.finish().await;
}

#[tokio::test]
async fn a_guest_is_refused_the_org_figures() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    let guest = person(pool, org, "guest").await;
    let svc = service(pool.clone(), 0);

    let refused = svc.get_storage(&caller(guest, org, OrgRole::Guest)).await;

    assert!(
        matches!(refused, Err(WorkspaceError::PermissionDenied)),
        "a guest read is refused: {refused:?}"
    );
    db.finish().await;
}

#[tokio::test]
async fn the_read_takes_no_lock_on_the_ledger_row() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    let member = person(pool, org, "member").await;
    seed_ledger(pool, org, 5, 0, 0).await;
    let svc = service(pool.clone(), 0);

    // Another transaction holds the row FOR UPDATE, as a writer would.
    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT org_id FROM workspace_org_storage WHERE org_id = $1 FOR UPDATE")
        .bind(org)
        .fetch_one(&mut *holder)
        .await
        .unwrap();

    let read = tokio::time::timeout(
        Duration::from_secs(5),
        svc.get_storage(&caller(member, org, OrgRole::Member)),
    )
    .await;
    holder.commit().await.unwrap();

    let storage = read
        .expect("the storage read finished while the ledger row was held")
        .unwrap();
    assert_eq!(storage.active_bytes, 5);
    assert_eq!(storage.used_bytes, 5);
    db.finish().await;
}

#[tokio::test]
async fn an_attached_file_counts_active_and_list_rows_carry_the_file_summary() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    let member = person(pool, org, "member").await;
    let svc = service(pool.clone(), 0);
    let who = caller(member, org, OrgRole::Member);

    let blob = ready_blob(pool, org, member, 200, "image/jpeg").await;
    reservation(pool, org, blob, 200).await;
    // A pending upload counts in used but not active, before the attach.
    let before = svc.get_storage(&who).await.unwrap();
    assert_eq!(before.active_bytes, 0);
    assert_eq!(before.used_bytes, 200);

    let view = svc.attach_file(&who, blob, None, None).await.unwrap();
    let file_id = view.id;
    let file_summary = view
        .file_summary
        .clone()
        .expect("the attach answer carries the file summary");
    assert_eq!(file_summary.size_bytes, 200);
    assert_eq!(file_summary.content_type, "image/jpeg");
    assert!(!file_summary.has_thumbnail);

    let after = svc.get_storage(&who).await.unwrap();
    assert_eq!(after.active_bytes, 200);
    assert_eq!(after.used_bytes, 200);

    let doc = svc
        .create_asset(
            &who,
            CreateAssetInput {
                kind: AssetKind::Doc,
                title: "Plan".to_owned(),
                space_id: None,
            },
        )
        .await
        .unwrap();

    let page = svc
        .list_assets(
            &who,
            &AssetListQuery {
                view: View::MyDrive,
                space_id: None,
                q: None,
                kinds: Vec::new(),
                owner_id: None,
                sort: AssetSort::default(),
                limit: 50,
            },
            None,
        )
        .await
        .unwrap();

    let file_row = page
        .data
        .iter()
        .find(|row| row.id == file_id)
        .expect("the file is in My Drive");
    assert_eq!(
        file_row.file_summary,
        Some(achilles_workspace::assets::view::FileSummaryView {
            size_bytes: 200,
            content_type: "image/jpeg".to_owned(),
            has_thumbnail: false,
        })
    );
    assert!(
        file_row.current_version.is_none(),
        "list rows keep currentVersion null"
    );
    let doc_row = page
        .data
        .iter()
        .find(|row| row.id == doc.id)
        .expect("the doc is in My Drive");
    assert!(doc_row.file_summary.is_none(), "a doc has no file summary");

    // A thumbnail flips hasThumbnail on the next list read.
    let version_id = view.current_version.expect("attach carries a version").id;
    let thumb = ready_blob(pool, org, member, 30, "image/webp").await;
    reservation(pool, org, thumb, 30).await;
    svc.commit_thumbnail(&who, file_id, version_id, thumb)
        .await
        .unwrap();

    let single = svc.get_asset(&who, file_id).await.unwrap();
    let single_summary = single
        .file_summary
        .expect("a single read carries the summary");
    assert!(single_summary.has_thumbnail);
    assert!(single.current_version.is_some());

    let page = svc
        .list_assets(
            &who,
            &AssetListQuery {
                view: View::MyDrive,
                space_id: None,
                q: None,
                kinds: Vec::new(),
                owner_id: None,
                sort: AssetSort::default(),
                limit: 50,
            },
            None,
        )
        .await
        .unwrap();
    let file_row = page
        .data
        .iter()
        .find(|row| row.id == file_id)
        .expect("the file is still in My Drive");
    assert!(
        file_row
            .file_summary
            .as_ref()
            .is_some_and(|summary| summary.has_thumbnail)
    );
    db.finish().await;
}

#[tokio::test]
async fn a_file_without_a_current_version_has_no_file_summary() {
    let db = TestDb::new().await;
    let pool = &db.pool;
    let org = org(pool).await;
    let member = person(pool, org, "member").await;
    let svc = service(pool.clone(), 0);
    let who = caller(member, org, OrgRole::Member);

    // Attached through the service, so the owner's grant exists, then the current version pointer
    // is cleared. The joins of the list query and the single read both find nothing, so neither
    // answer may invent a zero summary.
    let blob = ready_blob(pool, org, member, 200, "image/jpeg").await;
    reservation(pool, org, blob, 200).await;
    let file_id = svc.attach_file(&who, blob, None, None).await.unwrap().id;
    sqlx::query(
        "UPDATE workspace_assets SET current_file_version_id = NULL \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(file_id)
    .execute(pool)
    .await
    .unwrap();

    let page = svc
        .list_assets(
            &who,
            &AssetListQuery {
                view: View::MyDrive,
                space_id: None,
                q: None,
                kinds: Vec::new(),
                owner_id: None,
                sort: AssetSort::default(),
                limit: 50,
            },
            None,
        )
        .await
        .unwrap();
    let row = page
        .data
        .iter()
        .find(|row| row.id == file_id)
        .expect("the file is in My Drive");
    assert!(
        row.file_summary.is_none(),
        "a list row of a file with no version has no summary"
    );

    let single = svc.get_asset(&who, file_id).await.unwrap();
    assert!(
        single.file_summary.is_none(),
        "a single read of a file with no version has no summary"
    );
    assert!(single.current_version.is_none());
    db.finish().await;
}
