use achilles_audit::AuditContext;
use sqlx::{Postgres, Transaction};

use crate::error::PermError;
use crate::types::{OrgId, Tuple};

/// The only writer of `permission_tuples`. It takes a transaction, so a batch and its audit rows
/// commit or roll back together.
#[derive(Debug)]
pub struct PgTupleWriter;

impl PgTupleWriter {
    /// Inserts `tuples` into `org` and records one `permission.granted` audit row per tuple that
    /// was not already present. One rejected tuple rejects the whole batch.
    pub async fn write(
        tx: &mut Transaction<'_, Postgres>,
        org: OrgId,
        ctx: &AuditContext,
        tuples: &[Tuple],
    ) -> Result<(), PermError> {
        let _ = (tx, org, ctx, tuples);
        Err(PermError::Storage("not implemented yet".to_owned()))
    }

    /// Deletes `tuples` from `org` and records one `permission.revoked` audit row per tuple that
    /// existed.
    pub async fn delete(
        tx: &mut Transaction<'_, Postgres>,
        org: OrgId,
        ctx: &AuditContext,
        tuples: &[Tuple],
    ) -> Result<(), PermError> {
        let _ = (tx, org, ctx, tuples);
        Err(PermError::Storage("not implemented yet".to_owned()))
    }
}
