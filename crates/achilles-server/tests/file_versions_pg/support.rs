//! Rows written by plain SQL, so a test sets up its state without the code under test. Every
//! insert also works on the schema before the version history migrations.

use sqlx::PgPool;
use uuid::Uuid;

/// The columns the version history adds to `workspace_file_versions`.
pub const NEW_COLUMNS: [&str; 5] = [
    "filename",
    "restored_from_version",
    "superseded_at",
    "unpinned_at",
    "uploaded_blob_id",
];

pub async fn org(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Version Org')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

/// An active member of `org`: only a member can own a file.
pub async fn member(pool: &PgPool, org: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO users (id, display_name, password_hash, status) \
         VALUES ($1, 'Version Member', 'test-hash', 'active')",
    )
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    )
    .bind(Uuid::now_v7())
    .bind(org)
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// A ready 200 byte blob of the detected type `kind`.
pub async fn blob(pool: &PgPool, org: Uuid, kind: &str) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, status, storage_key, detected_type, \
          expires_at, uploaded_at) \
         VALUES ($1, $2, $3, 200, $4, 'photo.jpg', 'ready', $5, $4, \
          now() + interval '1 hour', now())",
    )
    .bind(id)
    .bind(org)
    .bind(vec![0_u8; 32])
    .bind(kind)
    .bind(format!("blobs/{org}/{id}"))
    .execute(pool)
    .await
    .unwrap();
    id
}

pub async fn file_asset(pool: &PgPool, org: Uuid, owner: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_assets (id, org_id, kind, title, owner_id) \
         VALUES ($1, $2, 'file', 'photo.jpg', $3)",
    )
    .bind(id)
    .bind(org)
    .bind(owner)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// Version `number` of `asset` on a new blob. The file's pointer does not move.
pub async fn version(pool: &PgPool, org: Uuid, asset: Uuid, number: i32) -> Uuid {
    let content = blob(pool, org, "image/jpeg").await;
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_file_versions (id, org_id, asset_id, version_number, blob_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(id)
    .bind(org)
    .bind(asset)
    .bind(number)
    .bind(content)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// Makes `version` an old upload, so a time copied from `created_at` differs from one set now.
pub async fn uploaded_a_year_ago(pool: &PgPool, version: Uuid) {
    let aged = sqlx::query(
        "UPDATE workspace_file_versions SET created_at = now() - interval '1 year' WHERE id = $1",
    )
    .bind(version)
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(aged.rows_affected(), 1);
}

/// What any write of a version row would change: the row's transaction and `updated_at`.
pub async fn row_stamp(pool: &PgPool, version: Uuid) -> (String, String) {
    sqlx::query_as("SELECT xmin::text, updated_at::text FROM workspace_file_versions WHERE id = $1")
        .bind(version)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Moves the file's current version pointer, in a transaction of its own.
pub async fn point(pool: &PgPool, asset: Uuid, version: Option<Uuid>) {
    let moved = sqlx::query(
        "UPDATE workspace_assets SET current_file_version_id = $2, updated_at = now() \
         WHERE id = $1",
    )
    .bind(asset)
    .bind(version)
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(moved.rows_affected(), 1);
}

/// `superseded_at` as text, to compare one moment with another.
pub async fn superseded(pool: &PgPool, version: Uuid) -> Option<String> {
    sqlx::query_scalar("SELECT superseded_at::text FROM workspace_file_versions WHERE id = $1")
        .bind(version)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Whether `superseded_at` was set within the last minute; `None` when it is not set.
pub async fn superseded_now(pool: &PgPool, version: Uuid) -> Option<bool> {
    sqlx::query_scalar(
        "SELECT superseded_at BETWEEN now() - interval '1 minute' AND now() \
         FROM workspace_file_versions WHERE id = $1",
    )
    .bind(version)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// How many of [`NEW_COLUMNS`] the version table has.
pub async fn new_columns(pool: &PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM information_schema.columns \
         WHERE table_name = 'workspace_file_versions' AND column_name = ANY ($1)",
    )
    .bind(NEW_COLUMNS.map(str::to_owned).to_vec())
    .fetch_one(pool)
    .await
    .unwrap()
}
