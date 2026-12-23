//! Blob rows in each state that is not `ready`, written as the upload routes will write them.
//! Shared by the pg tests of the crates that read blobs (`#[path]` include).
#![allow(dead_code, reason = "each test binary uses its own part of this")]

use sqlx::PgPool;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unready {
    /// A single PUT upload that has not completed: what every reader knows today.
    SinglePending,
    Pending,
    Verifying,
    Failed,
}

impl Unready {
    pub const ALL: [Self; 4] = [
        Self::SinglePending,
        Self::Pending,
        Self::Verifying,
        Self::Failed,
    ];
    pub const MULTIPART: [Self; 3] = [Self::Pending, Self::Verifying, Self::Failed];

    pub const fn status(self) -> &'static str {
        match self {
            Self::SinglePending | Self::Pending => "pending",
            Self::Verifying => "verifying",
            Self::Failed => "failed",
        }
    }

    /// The state of the upload row that goes with a multipart blob.
    const fn upload_state(self) -> Option<&'static str> {
        match self {
            Self::SinglePending => None,
            Self::Pending => Some("open"),
            Self::Verifying => Some("verifying"),
            Self::Failed => Some("failed"),
        }
    }
}

/// A blob of 2048 bytes in `kind`, uploaded by `by`, with owner and viewer tuples and, for a
/// multipart one, its upload row. It carries an image type although no unready blob has one yet,
/// so a reader that refuses it can only do so for its status.
pub async fn unready_blob(pool: &PgPool, org: Uuid, by: Uuid, kind: Unready) -> Uuid {
    let id = Uuid::now_v7();
    let single = kind == Unready::SinglePending;
    sqlx::query(
        "INSERT INTO blobs \
         (id, org_id, sha256, size, content_type, filename, uploaded_by, status, upload_kind, \
          detected_type, expires_at) \
         VALUES ($1, $2, $3, 2048, 'image/png', 'photo.png', $4, $5, $6, 'image/png', \
          now() + interval '1 hour')",
    )
    .bind(id)
    .bind(org)
    .bind(single.then(|| vec![7_u8; 32]))
    .bind(by)
    .bind(kind.status())
    .bind(if single { "single" } else { "multipart" })
    .execute(pool)
    .await
    .unwrap();
    for relation in ["owner", "viewer"] {
        sqlx::query(
            "INSERT INTO permission_tuples \
               (id, org_id, object_type, object_id, relation, subject_type, subject_id) \
             VALUES ($1, $2, 'blob', $3, $4, 'user', $5)",
        )
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(id)
        .bind(relation)
        .bind(by)
        .execute(pool)
        .await
        .unwrap();
    }
    if let Some(state) = kind.upload_state() {
        upload_row(pool, org, id, &format!("blobs/{org}/{id}/parts"), state).await;
    }
    id
}

/// An upload row for the blob `id`, with `upload_id` "upload-1".
pub async fn upload_row(pool: &PgPool, org: Uuid, id: Uuid, key: &str, state: &str) {
    sqlx::query(
        "INSERT INTO blob_multipart_uploads \
         (org_id, blob_id, storage_key, upload_id, part_size_bytes, expected_parts, state, \
          expires_at, next_verify_at) \
         VALUES ($1, $2, $3, 'upload-1', 8388608, 1, $4, now() + interval '1 day', \
          CASE WHEN $4 IN ('completing', 'verifying') THEN now() END)",
    )
    .bind(org)
    .bind(id)
    .bind(key)
    .bind(state)
    .execute(pool)
    .await
    .unwrap();
}

/// A reservation of the blob's size that runs out `secs` from now, counted in the ledger.
pub async fn reserve(pool: &PgPool, org: Uuid, blob: Uuid, secs: i32) {
    sqlx::query(
        "INSERT INTO workspace_upload_reservations (org_id, blob_id, size_bytes, expires_at) \
         VALUES ($1, $2, 2048, now() + $3 * interval '1 second')",
    )
    .bind(org)
    .bind(blob)
    .bind(secs)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workspace_org_storage (org_id, reserved_bytes) VALUES ($1, 2048) \
         ON CONFLICT (org_id) DO UPDATE \
         SET reserved_bytes = workspace_org_storage.reserved_bytes + 2048",
    )
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
}
