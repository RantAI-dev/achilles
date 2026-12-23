//! The import job wire envelope and the stored row (docs/conventions.md jobs section).
//!
//! A job view always carries every field, with `null` for no value. Timestamps are RFC 3339
//! UTC with three decimals. A `failed` job carries the standard error object; the database
//! check constraint guarantees its three columns are set exactly then.

use achilles_core::time::format_epoch_ms;
use serde::Serialize;
use uuid::Uuid;

use crate::payload::Dropped;

/// Job lifecycle status (`queued`, `running`, `succeeded`, `failed`, `cancelled`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OfficeImportJobStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

impl OfficeImportJobStatus {
    /// The database and wire value (`queued`, `running`, ...).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    /// Parses a database value back into a status.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "queued" => Some(Self::Queued),
            "running" => Some(Self::Running),
            "succeeded" => Some(Self::Succeeded),
            "failed" => Some(Self::Failed),
            "cancelled" => Some(Self::Cancelled),
            _ => None,
        }
    }

    /// Whether the job will never change state again.
    #[must_use]
    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Cancelled)
    }
}

/// The standard error object carried by a failed job: `code`, `message`, `requestId`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeImportJobError {
    pub code: String,
    pub message: String,
    pub request_id: String,
}

/// The job as clients see it. Every field is always present; `null` means no value.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeImportJobView {
    pub id: Uuid,
    pub format: String,
    pub status: OfficeImportJobStatus,
    pub title: String,
    pub space_id: Option<Uuid>,
    pub result_asset_id: Option<Uuid>,
    /// What the file has and the import left out, once it succeeded.
    pub dropped: Vec<Dropped>,
    pub error: Option<OfficeImportJobError>,
    pub created_at: String,
    pub updated_at: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
}

/// The response body for one job: the view itself (`202` on enqueue, the job on reads).
pub type OfficeImportJobResponse = OfficeImportJobView;

/// One `office_import_jobs` row. Timestamps ride as epoch milliseconds, formatted for the
/// wire by [`OfficeImportJob::view`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OfficeImportJob {
    pub id: Uuid,
    pub org_id: Uuid,
    pub created_by: Uuid,
    pub source_blob_id: Uuid,
    pub format: String,
    pub target_space_id: Option<Uuid>,
    pub title: String,
    pub dropped: Vec<Dropped>,
    /// How many times the job was claimed.
    pub attempts: i16,
    pub status: OfficeImportJobStatus,
    pub result_asset_id: Option<Uuid>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub error_status: Option<i16>,
    pub request_id: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub started_at_ms: Option<i64>,
    pub finished_at_ms: Option<i64>,
    /// The running claim's expiry in epoch milliseconds.
    pub lease_expires_at_ms: Option<i64>,
    /// The live claim's id while running; stale workers cannot settle under another id.
    pub claim_id: Option<Uuid>,
    /// The active source blob while queued/running (the FK that blocks blob deletion).
    pub active_source_blob_id: Option<Uuid>,
}

impl OfficeImportJob {
    /// The wire view of this row.
    #[must_use]
    pub fn view(&self) -> OfficeImportJobView {
        let error = match self.status {
            OfficeImportJobStatus::Failed => Some(OfficeImportJobError {
                // The check constraint sets all three on failure; the fallbacks only keep a
                // hand-built row from panicking.
                code: self
                    .error_code
                    .clone()
                    .unwrap_or_else(|| "internal".to_owned()),
                message: self
                    .error_message
                    .clone()
                    .unwrap_or_else(|| "The import failed.".to_owned()),
                request_id: self.request_id.clone(),
            }),
            _ => None,
        };
        OfficeImportJobView {
            id: self.id,
            format: self.format.clone(),
            status: self.status,
            title: self.title.clone(),
            space_id: self.target_space_id,
            result_asset_id: self.result_asset_id,
            dropped: self.dropped.clone(),
            error,
            created_at: format_epoch_ms(self.created_at_ms),
            updated_at: format_epoch_ms(self.updated_at_ms),
            started_at: self.started_at_ms.map(format_epoch_ms),
            finished_at: self.finished_at_ms.map(format_epoch_ms),
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    fn job(status: OfficeImportJobStatus) -> OfficeImportJob {
        let source_blob_id = Uuid::now_v7();
        let active_source_blob_id = match status {
            OfficeImportJobStatus::Queued | OfficeImportJobStatus::Running => Some(source_blob_id),
            _ => None,
        };
        OfficeImportJob {
            id: Uuid::now_v7(),
            org_id: Uuid::now_v7(),
            created_by: Uuid::now_v7(),
            source_blob_id,
            format: "xlsx".to_owned(),
            target_space_id: None,
            title: "Office budget".to_owned(),
            dropped: Vec::new(),
            attempts: 0,
            status,
            result_asset_id: None,
            error_code: (status == OfficeImportJobStatus::Failed)
                .then(|| "payload_too_large".to_owned()),
            error_message: (status == OfficeImportJobStatus::Failed)
                .then(|| "The file is too large.".to_owned()),
            error_status: (status == OfficeImportJobStatus::Failed).then_some(413),
            request_id: "req-1".to_owned(),
            created_at_ms: 1_796_292_000_123,
            updated_at_ms: 1_796_292_001_000,
            started_at_ms: (status != OfficeImportJobStatus::Queued).then_some(1_796_292_000_500),
            finished_at_ms: None,
            lease_expires_at_ms: (status == OfficeImportJobStatus::Running)
                .then_some(1_796_292_060_500),
            claim_id: (status == OfficeImportJobStatus::Running).then(Uuid::now_v7),
            active_source_blob_id,
        }
    }

    #[test]
    fn failed_view_carries_the_error_object_and_always_present_nulls() {
        let failed = job(OfficeImportJobStatus::Failed).view();
        let value = serde_json::to_value(&failed).unwrap();
        assert_eq!(value["status"], "failed");
        assert_eq!(value["error"]["code"], "payload_too_large");
        assert_eq!(value["error"]["requestId"], "req-1");
        assert_eq!(value["createdAt"], "2026-12-03T10:00:00.123Z");
        assert_eq!(value["resultAssetId"], serde_json::Value::Null);
        assert_eq!(value["finishedAt"], serde_json::Value::Null);

        let queued = job(OfficeImportJobStatus::Queued).view();
        let value = serde_json::to_value(&queued).unwrap();
        assert_eq!(value["status"], "queued");
        assert_eq!(value["error"], serde_json::Value::Null);
        assert_eq!(value["startedAt"], serde_json::Value::Null);
        // No snake_case key crosses the wire.
        let object = value.as_object().unwrap();
        assert!(object.keys().all(|key| !key.contains('_')), "{object:?}");
    }

    #[test]
    fn status_values_round_trip_and_terminal_states_are_marked() {
        for status in [
            OfficeImportJobStatus::Queued,
            OfficeImportJobStatus::Running,
            OfficeImportJobStatus::Succeeded,
            OfficeImportJobStatus::Failed,
            OfficeImportJobStatus::Cancelled,
        ] {
            assert_eq!(OfficeImportJobStatus::parse(status.as_str()), Some(status));
        }
        assert_eq!(OfficeImportJobStatus::parse("done"), None);
        assert!(OfficeImportJobStatus::Succeeded.is_terminal());
        assert!(OfficeImportJobStatus::Failed.is_terminal());
        assert!(OfficeImportJobStatus::Cancelled.is_terminal());
        assert!(!OfficeImportJobStatus::Queued.is_terminal());
        assert!(!OfficeImportJobStatus::Running.is_terminal());
    }
}
