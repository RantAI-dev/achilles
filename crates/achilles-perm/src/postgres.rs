use sqlx::PgPool;
use uuid::Uuid;

use crate::error::PermError;
use crate::policy::{self, ReadPath};
use crate::service::{BoxFuture, PermissionService};
use crate::types::{ObjectRef, ObjectType, OrgId, Relation, Subject};

/// The production [`PermissionService`], reading `permission_tuples`.
#[derive(Clone, Debug)]
pub struct PgPermissionService {
    pool: PgPool,
}

/// Parameters, in order: org, object type, object id, relation, subject type, subject id.
const CHECK_SQL: &str = "SELECT EXISTS (\
    SELECT 1 FROM permission_tuples \
    WHERE org_id = $1 AND object_type = $2 AND object_id = $3 AND relation = $4 \
      AND subject_type = $5 AND subject_id = $6 AND subject_relation IS NULL \
    UNION ALL \
    SELECT 1 FROM permission_tuples edge \
    WHERE edge.org_id = $1 AND edge.object_type = $2 AND edge.object_id = $3 \
      AND edge.relation = $4 AND edge.subject_relation IS NOT NULL \
      AND EXISTS (\
          SELECT 1 FROM permission_tuples member \
          WHERE member.org_id = $1 \
            AND member.object_type = edge.subject_type \
            AND member.object_id = edge.subject_id \
            AND member.relation = edge.subject_relation \
            AND member.subject_type = $5 AND member.subject_id = $6 \
            AND member.subject_relation IS NULL) \
    LIMIT 1)";

/// The direct half only: what a guest, or any subject on a single object, may be asked.
const CHECK_DIRECT_SQL: &str = "SELECT EXISTS (\
    SELECT 1 FROM permission_tuples \
    WHERE org_id = $1 AND object_type = $2 AND object_id = $3 AND relation = $4 \
      AND subject_type = $5 AND subject_id = $6 AND subject_relation IS NULL)";

/// Parameters, in order: org, object type, relation, subject type, subject id.
const LIST_SQL: &str = "SELECT DISTINCT granted.object_id FROM permission_tuples granted \
    WHERE granted.org_id = $1 AND granted.object_type = $2 AND granted.relation = $3 \
      AND (\
          (granted.subject_type = $4 AND granted.subject_id = $5 \
              AND granted.subject_relation IS NULL) \
          OR (granted.subject_relation IS NOT NULL AND EXISTS (\
              SELECT 1 FROM permission_tuples member \
              WHERE member.org_id = $1 \
                AND member.object_type = granted.subject_type \
                AND member.object_id = granted.subject_id \
                AND member.relation = granted.subject_relation \
                AND member.subject_type = $4 AND member.subject_id = $5 \
                AND member.subject_relation IS NULL))\
      ) \
    ORDER BY granted.object_id";

const LIST_DIRECT_SQL: &str = "SELECT DISTINCT granted.object_id FROM permission_tuples granted \
    WHERE granted.org_id = $1 AND granted.object_type = $2 AND granted.relation = $3 \
      AND granted.subject_type = $4 AND granted.subject_id = $5 \
      AND granted.subject_relation IS NULL \
    ORDER BY granted.object_id";

impl PgPermissionService {
    #[must_use]
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl PermissionService for PgPermissionService {
    fn check<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object: &'a ObjectRef,
    ) -> BoxFuture<'a, Result<bool, PermError>> {
        Box::pin(async move {
            // The guest rules are decided by the shared policy layer, before any lookup.
            let sql = match policy::read_path(subject, object.object_type()) {
                ReadPath::Deny => return Ok(false),
                ReadPath::DirectOnly => CHECK_DIRECT_SQL,
                ReadPath::DirectAndOneHop => CHECK_SQL,
            };
            sqlx::query_scalar(sql)
                .bind(org.as_uuid())
                .bind(object.object_type().as_str())
                .bind(object.id())
                .bind(relation.as_str())
                .bind(subject.kind().as_str())
                .bind(subject.id())
                .fetch_one(&self.pool)
                .await
                .map_err(|err| PermError::Storage(err.to_string()))
        })
    }

    fn list_objects<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        Box::pin(async move {
            let sql = match policy::read_path(subject, object_type) {
                ReadPath::Deny => return Ok(Vec::new()),
                ReadPath::DirectOnly => LIST_DIRECT_SQL,
                ReadPath::DirectAndOneHop => LIST_SQL,
            };
            sqlx::query_scalar(sql)
                .bind(org.as_uuid())
                .bind(object_type.as_str())
                .bind(relation.as_str())
                .bind(subject.kind().as_str())
                .bind(subject.id())
                .fetch_all(&self.pool)
                .await
                .map_err(|err| PermError::Storage(err.to_string()))
        })
    }
}
