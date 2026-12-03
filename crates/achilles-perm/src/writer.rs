use achilles_audit::{AuditContext, AuditEvent, Outcome};
use serde_json::json;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use crate::error::PermError;
use crate::policy;
use crate::types::{OrgId, Tuple, TupleSubject};

const GRANTED: &str = "permission.granted";
const REVOKED: &str = "permission.revoked";

const INSERT_TUPLE_SQL: &str = "INSERT INTO permission_tuples \
    (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) \
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
    ON CONFLICT ON CONSTRAINT uq_permission_tuples_tuple DO NOTHING";

const DELETE_TUPLE_SQL: &str = "DELETE FROM permission_tuples \
    WHERE org_id = $1 AND object_type = $2 AND object_id = $3 AND relation = $4 \
      AND subject_type = $5 AND subject_id = $6 AND subject_relation IS NOT DISTINCT FROM $7";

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
        // The whole batch is validated before the first statement, so one rejected tuple writes
        // nothing, not even the audit row of an accepted sibling.
        policy::check_batch(tuples)?;
        for tuple in tuples {
            let (subject_type, subject_id, subject_relation) = subject_columns(&tuple.subject);
            let inserted = sqlx::query(INSERT_TUPLE_SQL)
                .bind(Uuid::now_v7())
                .bind(org.as_uuid())
                .bind(tuple.object.object_type().as_str())
                .bind(tuple.object.id())
                .bind(tuple.relation.as_str())
                .bind(subject_type)
                .bind(subject_id)
                .bind(subject_relation)
                .execute(&mut **tx)
                .await
                .map_err(|err| PermError::Storage(err.to_string()))?;
            if inserted.rows_affected() > 0 {
                achilles_audit::record(tx, &event(org, ctx, GRANTED, tuple)).await?;
            }
        }
        Ok(())
    }

    /// Deletes `tuples` from `org` and records one `permission.revoked` audit row per tuple that
    /// existed.
    pub async fn delete(
        tx: &mut Transaction<'_, Postgres>,
        org: OrgId,
        ctx: &AuditContext,
        tuples: &[Tuple],
    ) -> Result<(), PermError> {
        policy::check_batch(tuples)?;
        for tuple in tuples {
            let (subject_type, subject_id, subject_relation) = subject_columns(&tuple.subject);
            let deleted = sqlx::query(DELETE_TUPLE_SQL)
                .bind(org.as_uuid())
                .bind(tuple.object.object_type().as_str())
                .bind(tuple.object.id())
                .bind(tuple.relation.as_str())
                .bind(subject_type)
                .bind(subject_id)
                .bind(subject_relation)
                .execute(&mut **tx)
                .await
                .map_err(|err| PermError::Storage(err.to_string()))?;
            if deleted.rows_affected() > 0 {
                achilles_audit::record(tx, &event(org, ctx, REVOKED, tuple)).await?;
            }
        }
        Ok(())
    }
}

/// The stored subject columns: `subject_type`, `subject_id`, `subject_relation`.
fn subject_columns(subject: &TupleSubject) -> (&str, Uuid, Option<&str>) {
    match subject {
        TupleSubject::Subject(subject) => (subject.kind().as_str(), subject.id(), None),
        TupleSubject::Userset(userset) => (
            userset.object.object_type().as_str(),
            userset.object.id(),
            Some(userset.relation.as_str()),
        ),
        TupleSubject::Object(object) => (object.object_type().as_str(), object.id(), None),
    }
}

/// The audit row of one grant or revoke.
fn event(org: OrgId, ctx: &AuditContext, action: &str, tuple: &Tuple) -> AuditEvent {
    AuditEvent {
        org_id: Some(org.as_uuid()),
        actor: ctx.actor,
        request_id: ctx.request_id.clone(),
        action: action.to_owned(),
        object_type: Some(tuple.object.object_type().as_str().to_owned()),
        object_id: Some(tuple.object.id()),
        outcome: Outcome::Succeeded,
        metadata: json!({
            "relation": tuple.relation.as_str(),
            "subject": tuple.subject.to_string(),
        }),
    }
}
