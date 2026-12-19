use achilles_audit::{AuditContext, AuditEvent, Outcome};
use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, insert_outbox_event};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::PermError;
use crate::policy;
use crate::types::{OrgId, Tuple, TupleSubject};

const GRANTED: &str = "permission.granted";
const REVOKED: &str = "permission.revoked";
const PERMISSION_TUPLE_AGGREGATE: &str = "permission_tuple";

const INSERT_TUPLE_SQL: &str = "INSERT INTO permission_tuples \
    (id, org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation) \
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
    ON CONFLICT ON CONSTRAINT uq_permission_tuples_tuple DO NOTHING";

const DELETE_TUPLE_SQL: &str = "DELETE FROM permission_tuples \
    WHERE org_id = $1 AND object_type = $2 AND object_id = $3 AND relation = $4 \
      AND subject_type = $5 AND subject_id = $6 AND subject_relation IS NOT DISTINCT FROM $7 \
    RETURNING id";

/// The only writer of `permission_tuples`. It takes a transaction, so a batch and its audit rows
/// commit or roll back together.
#[derive(Debug)]
pub struct PgTupleWriter;

impl PgTupleWriter {
    /// Inserts `tuples` into `org` and records one `permission.granted` audit row per tuple that
    /// was not already present. One rejected tuple rejects the whole batch.
    pub async fn write(
        conn: &mut PgConnection,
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
                .execute(&mut *conn)
                .await
                .map_err(|err| PermError::Storage(err.to_string()))?;
            if inserted.rows_affected() > 0 {
                achilles_audit::record(conn, &event(org, ctx, GRANTED, tuple)).await?;
            }
        }
        Ok(())
    }

    /// Deletes `tuples` from `org` and, for each tuple that actually existed and was deleted,
    /// atomically records one `permission.revoked` audit row and one `permission.revoked`
    /// `DeliveryMode::Aggregate` row in `outbox_events`. Missing tuples and duplicates already
    /// removed earlier in the batch emit neither row. The server's dispatcher routes each row
    /// through its `permission_tuple` handler, which frames the people the tuple may have cut
    /// off; the per-process tailers still read the same rows for document-socket rechecks.
    ///
    /// # Post-commit wake contract
    ///
    /// Because this method operates on the caller's `&mut PgConnection` transaction, callers owning
    /// `tx.commit()` must wake the shared `outbox_wake` `Notify` (`tokio::sync::Notify`) immediately
    /// after committing so `run_dispatcher` marks the rows `published` and wakes `claimed` without
    /// waiting for the 1 s dispatcher poll backstop.
    ///
    /// # Consumption contracts
    ///
    /// The row is `DeliveryMode::Aggregate`: the dispatcher claims it after the commit and its
    /// `permission_tuple` handler frames the people the deleted tuple may have cut off, once per
    /// person per row. The per-process tailers read the same rows independently of the
    /// dispatcher's claim state (they never claim, update or delete), so a row both frames the
    /// gateway and rechecks live document sockets.
    ///
    /// Because a lower `tx_id` can commit after a higher `tx_id`, each per-process W4-3 tailer
    /// must initialize its boot watermark strictly below `pg_snapshot_xmin(pg_current_snapshot())`
    /// (or track open outbox writers via `achilles-notify`'s advisory lock `(1313821766, 0)`),
    /// never raw `max(tx_id)`, and only advance its `(tx_id, id)` cursor across `tx_id` strictly
    /// below that safe frontier so out-of-order commits are never skipped. The 1 s dispatcher poll
    /// and W4-8's 60 s revalidation act as backstops.
    ///
    /// Re-check rules per `subjectKind` in the flat camelCase payload:
    /// - `subjectKind == "principal"` and `objectType == "asset"`: re-check `(orgId, subject)` on
    ///   `objectId`'s live sockets.
    /// - `subjectKind == "principal"` and `objectType` in `{"team", "group", "space", "org"}`:
    ///   re-check all live document sockets of `(orgId, subject)` in `orgId`.
    /// - `subjectKind == "userset"` or `subjectKind == "object"` (including `parent` removal): if
    ///   `objectType == "asset"`, re-check all live sockets on `objectId`; otherwise re-check all
    ///   live document sockets in `orgId`.
    pub async fn delete(
        conn: &mut PgConnection,
        org: OrgId,
        ctx: &AuditContext,
        tuples: &[Tuple],
    ) -> Result<(), PermError> {
        policy::check_batch(tuples)?;
        for tuple in tuples {
            let (subject_type, subject_id, subject_relation) = subject_columns(&tuple.subject);
            let deleted_id = sqlx::query_scalar::<_, Uuid>(DELETE_TUPLE_SQL)
                .bind(org.as_uuid())
                .bind(tuple.object.object_type().as_str())
                .bind(tuple.object.id())
                .bind(tuple.relation.as_str())
                .bind(subject_type)
                .bind(subject_id)
                .bind(subject_relation)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|err| PermError::Storage(err.to_string()))?;
            if let Some(tuple_id) = deleted_id {
                achilles_audit::record(conn, &event(org, ctx, REVOKED, tuple)).await?;
                insert_outbox_event(conn, &revocation_outbox_event(org, tuple_id, tuple)).await?;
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

/// Discriminator for the `subjectKind` field in `permission.revoked` outbox payloads.
fn subject_kind(subject: &TupleSubject) -> &'static str {
    match subject {
        TupleSubject::Subject(_) => "principal",
        TupleSubject::Userset(_) => "userset",
        TupleSubject::Object(_) => "object",
    }
}

/// Builds the `permission.revoked` outbox row for one deleted tuple.
fn revocation_outbox_event(org: OrgId, tuple_id: Uuid, tuple: &Tuple) -> NewOutboxEvent {
    let (subject_type, subject_id, subject_relation) = subject_columns(&tuple.subject);
    NewOutboxEvent {
        id: Uuid::now_v7(),
        org_id: Some(org.as_uuid()),
        event_type: REVOKED.to_owned(),
        aggregate_type: PERMISSION_TUPLE_AGGREGATE.to_owned(),
        aggregate_id: tuple_id,
        delivery_mode: DeliveryMode::Aggregate,
        target: None,
        payload: json!({
            "tupleId": tuple_id.hyphenated().to_string(),
            "orgId": org.as_uuid().hyphenated().to_string(),
            "objectType": tuple.object.object_type().as_str(),
            "objectId": tuple.object.id().hyphenated().to_string(),
            "relation": tuple.relation.as_str(),
            "subjectKind": subject_kind(&tuple.subject),
            "subjectType": subject_type,
            "subjectId": subject_id.hyphenated().to_string(),
            "subjectRelation": subject_relation,
        }),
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

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;
    use crate::types::{ObjectRef, ObjectType, Relation, Subject, SubjectType, Userset};

    fn org(n: u128) -> OrgId {
        OrgId::new(Uuid::from_u128(0x0a00_0000 + n)).unwrap()
    }

    fn obj(kind: &str, n: u128) -> ObjectRef {
        ObjectRef::new(ObjectType::new(kind).unwrap(), Uuid::from_u128(n)).unwrap()
    }

    fn rel(name: &str) -> Relation {
        Relation::new(name).unwrap()
    }

    #[test]
    fn revocation_outbox_event_serializes_principal_subject() {
        let org_id = org(1);
        let tuple_id = Uuid::from_u128(0xdead_beef_0001);
        let asset = obj("asset", 10);
        let user_id = Uuid::from_u128(101);
        let tuple = Tuple {
            object: asset.clone(),
            relation: rel("editor"),
            subject: TupleSubject::Subject(Subject::new(SubjectType::User, user_id).unwrap()),
        };

        let outbox = revocation_outbox_event(org_id, tuple_id, &tuple);

        assert!(!outbox.id.is_nil());
        assert_eq!(outbox.id.get_version(), Some(uuid::Version::SortRand));
        assert_eq!(outbox.org_id, Some(org_id.as_uuid()));
        assert_eq!(outbox.event_type, "permission.revoked");
        assert_eq!(outbox.aggregate_type, "permission_tuple");
        assert_eq!(outbox.aggregate_id, tuple_id);
        assert_eq!(outbox.delivery_mode, DeliveryMode::Aggregate);
        assert_eq!(outbox.target, None);
        assert_eq!(
            outbox.payload,
            json!({
                "tupleId": tuple_id.hyphenated().to_string(),
                "orgId": org_id.as_uuid().hyphenated().to_string(),
                "objectType": "asset",
                "objectId": asset.id().hyphenated().to_string(),
                "relation": "editor",
                "subjectKind": "principal",
                "subjectType": "user",
                "subjectId": user_id.hyphenated().to_string(),
                "subjectRelation": null,
            })
        );
    }

    #[test]
    fn revocation_outbox_event_serializes_userset_subject() {
        let org_id = org(2);
        let tuple_id = Uuid::from_u128(0xdead_beef_0002);
        let space = obj("space", 20);
        let team = obj("team", 30);
        let tuple = Tuple {
            object: space.clone(),
            relation: rel("viewer"),
            subject: TupleSubject::Userset(Userset {
                object: team.clone(),
                relation: rel("member"),
            }),
        };

        let outbox = revocation_outbox_event(org_id, tuple_id, &tuple);

        assert!(!outbox.id.is_nil());
        assert_eq!(outbox.id.get_version(), Some(uuid::Version::SortRand));
        assert_eq!(outbox.org_id, Some(org_id.as_uuid()));
        assert_eq!(outbox.event_type, "permission.revoked");
        assert_eq!(outbox.aggregate_type, "permission_tuple");
        assert_eq!(outbox.aggregate_id, tuple_id);
        assert_eq!(outbox.delivery_mode, DeliveryMode::Aggregate);
        assert_eq!(outbox.target, None);
        assert_eq!(
            outbox.payload,
            json!({
                "tupleId": tuple_id.hyphenated().to_string(),
                "orgId": org_id.as_uuid().hyphenated().to_string(),
                "objectType": "space",
                "objectId": space.id().hyphenated().to_string(),
                "relation": "viewer",
                "subjectKind": "userset",
                "subjectType": "team",
                "subjectId": team.id().hyphenated().to_string(),
                "subjectRelation": "member",
            })
        );
    }

    #[test]
    fn revocation_outbox_event_serializes_object_subject() {
        let org_id = org(3);
        let tuple_id = Uuid::from_u128(0xdead_beef_0003);
        let asset = obj("asset", 40);
        let space = obj("space", 50);
        let tuple = Tuple {
            object: asset.clone(),
            relation: rel("parent"),
            subject: TupleSubject::Object(space.clone()),
        };

        let outbox = revocation_outbox_event(org_id, tuple_id, &tuple);

        assert!(!outbox.id.is_nil());
        assert_eq!(outbox.id.get_version(), Some(uuid::Version::SortRand));
        assert_eq!(outbox.org_id, Some(org_id.as_uuid()));
        assert_eq!(outbox.event_type, "permission.revoked");
        assert_eq!(outbox.aggregate_type, "permission_tuple");
        assert_eq!(outbox.aggregate_id, tuple_id);
        assert_eq!(outbox.delivery_mode, DeliveryMode::Aggregate);
        assert_eq!(outbox.target, None);
        assert_eq!(
            outbox.payload,
            json!({
                "tupleId": tuple_id.hyphenated().to_string(),
                "orgId": org_id.as_uuid().hyphenated().to_string(),
                "objectType": "asset",
                "objectId": asset.id().hyphenated().to_string(),
                "relation": "parent",
                "subjectKind": "object",
                "subjectType": "space",
                "subjectId": space.id().hyphenated().to_string(),
                "subjectRelation": null,
            })
        );
    }
}
