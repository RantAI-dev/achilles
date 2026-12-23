use sqlx::{PgConnection, PgPool};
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

/// Direct principal check (fast path, and the full check for non-inherited guest checks).
/// Parameters: `$1=org_id, $2=object_type, $3=object_id, $4=relation, $5=subject_type, $6=subject_id`.
const CHECK_DIRECT_SQL: &str = "SELECT EXISTS (\
    SELECT 1 FROM permission_tuples \
    WHERE org_id = $1 AND object_type = $2 AND object_id = $3 AND relation = $4 \
      AND subject_type = $5 AND subject_id = $6 AND subject_relation IS NULL)";

/// Guest `parent`-only check for inherited relations (`viewer`, `commenter`, `editor`).
/// Never expands usersets and never traverses through or seeds from `org`, `team`, or `group`.
/// Parameters: `$1..$6` as above, `$7=max_depth`.
const CHECK_GUEST_PARENT_SQL: &str = "WITH RECURSIVE r(object_type, object_id, depth) AS (\
        SELECT $2::text, $3::uuid, 0 \
        UNION \
        SELECT t.subject_type, t.subject_id, r.depth + 1 \
        FROM r \
        JOIN permission_tuples t \
          ON t.org_id = $1 \
         AND t.object_type = r.object_type \
         AND t.object_id = r.object_id \
         AND t.relation = 'parent' \
         AND t.subject_relation IS NULL \
         AND t.subject_type NOT IN ('user', 'guest', 'bot', 'agent', 'org', 'team', 'group') \
        WHERE r.depth < $7\
    ) \
    SELECT EXISTS (\
        SELECT 1 \
        FROM r \
        JOIN permission_tuples d \
          ON d.org_id = $1 \
         AND d.object_type = r.object_type \
         AND d.object_id = r.object_id \
         AND d.relation = $4 \
         AND d.subject_type = $5 \
         AND d.subject_id = $6 \
         AND d.subject_relation IS NULL\
    )";

/// Recursive check over usersets and `parent` edges (for `INHERITED_RELATIONS`) up to `max_depth`.
/// Parameters: `$1..$6` as above, `$7=inherited_relations, $8=max_depth`.
const CHECK_RECURSIVE_SQL: &str = "WITH RECURSIVE r(object_type, object_id, relation, depth) AS (\
        SELECT $2::text, $3::uuid, $4::text, 0 \
        UNION \
        SELECT next.object_type, next.object_id, next.relation, r.depth + 1 \
        FROM r \
        CROSS JOIN LATERAL (\
            SELECT t.subject_type AS object_type, \
                   t.subject_id AS object_id, \
                   t.subject_relation AS relation \
            FROM permission_tuples t \
            WHERE t.org_id = $1 \
              AND t.object_type = r.object_type \
              AND t.object_id = r.object_id \
              AND t.relation = r.relation \
              AND t.subject_relation IS NOT NULL \
            UNION ALL \
            SELECT t.subject_type AS object_type, \
                   t.subject_id AS object_id, \
                   r.relation AS relation \
            FROM permission_tuples t \
            WHERE r.relation = ANY($7) \
              AND t.org_id = $1 \
              AND t.object_type = r.object_type \
              AND t.object_id = r.object_id \
              AND t.relation = 'parent' \
              AND t.subject_relation IS NULL \
              AND t.subject_type NOT IN ('user', 'guest', 'bot', 'agent')\
        ) next \
        WHERE r.depth < $8\
    ) \
    SELECT EXISTS (\
        SELECT 1 \
        FROM r \
        JOIN permission_tuples d \
          ON d.org_id = $1 \
         AND d.object_type = r.object_type \
         AND d.object_id = r.object_id \
         AND d.relation = r.relation \
         AND d.subject_type = $5 \
         AND d.subject_id = $6 \
         AND d.subject_relation IS NULL\
    )";

/// Direct-only `list_objects` (for non-inherited guest queries).
/// Parameters: `$1=org_id, $2=object_type, $3=relation, $4=subject_type, $5=subject_id`.
const LIST_DIRECT_SQL: &str = "SELECT DISTINCT granted.object_id FROM permission_tuples granted \
    WHERE granted.org_id = $1 AND granted.object_type = $2 AND granted.relation = $3 \
      AND granted.subject_type = $4 AND granted.subject_id = $5 \
      AND granted.subject_relation IS NULL \
    ORDER BY granted.object_id";

/// Guest `parent`-only `list_objects` for inherited relations (`viewer`, `commenter`, `editor`).
/// Never expands usersets and never seeds from or traverses through `org`, `team`, or `group`.
/// Parameters: `$1..$5` as above, `$6=max_depth`.
const LIST_GUEST_PARENT_SQL: &str = "WITH RECURSIVE held(object_type, object_id, depth) AS (\
        SELECT t.object_type, t.object_id, 0 \
        FROM permission_tuples t \
        WHERE t.org_id = $1 \
          AND t.relation = $3 \
          AND t.subject_type = $4 \
          AND t.subject_id = $5 \
          AND t.subject_relation IS NULL \
          AND t.object_type NOT IN ('org', 'team', 'group') \
        UNION \
        SELECT t.object_type, t.object_id, h.depth + 1 \
        FROM held h \
        JOIN permission_tuples t \
          ON t.org_id = $1 \
         AND t.subject_type = h.object_type \
         AND t.subject_id = h.object_id \
         AND t.relation = 'parent' \
         AND t.subject_relation IS NULL \
         AND t.object_type NOT IN ('org', 'team', 'group') \
        WHERE h.depth < $6\
    ) \
    SELECT DISTINCT object_id \
    FROM held \
    WHERE object_type = $2 \
    ORDER BY object_id";

/// Shallow guest `parent`-only `list_objects`: like [`LIST_GUEST_PARENT_SQL`] except a `parent`
/// step never leaves a node of the listed type (`$2`). The seed keeps a row of the listed type,
/// or any row when the listed type has a parent step (the seed guard in
/// [`LIST_RECURSIVE_SHALLOW_SQL`] explains why).
/// Parameters: `$1..$5` as above, `$6=max_depth`.
#[doc(hidden)]
pub const LIST_GUEST_PARENT_SHALLOW_SQL: &str = "WITH RECURSIVE held(object_type, object_id, depth) AS (\
        SELECT t.object_type, t.object_id, 0 \
        FROM permission_tuples t \
        WHERE t.org_id = $1 \
          AND t.relation = $3 \
          AND t.subject_type = $4 \
          AND t.subject_id = $5 \
          AND t.subject_relation IS NULL \
          AND t.object_type NOT IN ('org', 'team', 'group') \
          AND (t.object_type = $2 OR EXISTS (\
              SELECT 1 FROM permission_tuples p \
              WHERE p.org_id = $1 AND p.object_type = $2 AND p.relation = 'parent')) \
        UNION \
        SELECT t.object_type, t.object_id, h.depth + 1 \
        FROM held h \
        JOIN permission_tuples t \
          ON t.org_id = $1 \
         AND t.subject_type = h.object_type \
         AND t.subject_id = h.object_id \
         AND t.relation = 'parent' \
         AND h.object_type <> $2 \
         AND t.subject_relation IS NULL \
         AND t.object_type NOT IN ('org', 'team', 'group') \
        WHERE h.depth < $6\
    ) \
    SELECT DISTINCT object_id \
    FROM held \
    WHERE object_type = $2 \
    ORDER BY object_id";

/// Recursive `list_objects` over usersets and `parent` edges (for `INHERITED_RELATIONS`) up to
/// `max_depth`.
/// Parameters: `$1..$5` as above, `$6=inherited_relations, $7=max_depth`.
const LIST_RECURSIVE_SQL: &str = "WITH RECURSIVE held(object_type, object_id, relation, depth) AS (\
        SELECT t.object_type, t.object_id, t.relation, 0 \
        FROM permission_tuples t \
        WHERE t.org_id = $1 \
          AND t.subject_type = $4 \
          AND t.subject_id = $5 \
          AND t.subject_relation IS NULL \
        UNION \
        SELECT next.object_type, next.object_id, next.relation, h.depth + 1 \
        FROM held h \
        CROSS JOIN LATERAL (\
            SELECT t.object_type, t.object_id, t.relation \
            FROM permission_tuples t \
            WHERE t.org_id = $1 \
              AND t.subject_type = h.object_type \
              AND t.subject_id = h.object_id \
              AND t.subject_relation = h.relation \
            UNION ALL \
            SELECT t.object_type, t.object_id, h.relation \
            FROM permission_tuples t \
            WHERE h.relation = ANY($6) \
              AND t.org_id = $1 \
              AND t.subject_type = h.object_type \
              AND t.subject_id = h.object_id \
              AND t.subject_relation IS NULL \
              AND t.relation = 'parent'\
        ) next \
        WHERE h.depth < $7\
    ) \
    SELECT DISTINCT object_id \
    FROM held \
    WHERE object_type = $2 AND relation = $3 \
    ORDER BY object_id";

/// Shallow recursive `list_objects`: like [`LIST_RECURSIVE_SQL`] except a `parent` step never
/// leaves a node of the listed type (`$2`). The seed keeps only rows that can reach the listed
/// type: a node of that type, or a collection node (`org`, `team`, `group`) whose usersets expand
/// toward it. A node with an inherited relation (the only relation a `parent` step propagates)
/// seeds the walk only when the listed type has a parent step in this org, because only a parent
/// tuple of the listed type can carry such a node to it. Spaces have none, so a Space listing
/// seeds no asset row: without this guard every direct tuple of an owner (owner, editor,
/// commenter, viewer on each of 5,000 owned assets) enters the walk. A chat (`conversation`)
/// is a collection too, but only assets name one in a userset, so only an asset listing seeds it.
/// Parameters: `$1..$5` as above, `$6=inherited_relations, $7=max_depth`.
#[doc(hidden)]
pub const LIST_RECURSIVE_SHALLOW_SQL: &str = "WITH RECURSIVE held(object_type, object_id, relation, depth) AS (\
        SELECT t.object_type, t.object_id, t.relation, 0 \
        FROM permission_tuples t \
        WHERE t.org_id = $1 \
          AND t.subject_type = $4 \
          AND t.subject_id = $5 \
          AND t.subject_relation IS NULL \
          AND (t.object_type = $2 OR t.object_type IN ('org', 'team', 'group') \
               OR (t.object_type = 'conversation' AND $2 = 'asset') \
               OR (t.relation = ANY($6) AND EXISTS (\
                   SELECT 1 FROM permission_tuples p \
                   WHERE p.org_id = $1 AND p.object_type = $2 AND p.relation = 'parent'))) \
        UNION \
        SELECT next.object_type, next.object_id, next.relation, h.depth + 1 \
        FROM held h \
        CROSS JOIN LATERAL (\
            SELECT t.object_type, t.object_id, t.relation \
            FROM permission_tuples t \
            WHERE t.org_id = $1 \
              AND t.subject_type = h.object_type \
              AND t.subject_id = h.object_id \
              AND t.subject_relation = h.relation \
            UNION ALL \
            SELECT t.object_type, t.object_id, h.relation \
            FROM permission_tuples t \
            WHERE h.relation = ANY($6) \
              AND t.org_id = $1 \
              AND t.subject_type = h.object_type \
              AND t.subject_id = h.object_id \
              AND t.subject_relation IS NULL \
              AND t.relation = 'parent' \
              AND h.object_type <> $2\
        ) next \
        WHERE h.depth < $7\
    ) \
    SELECT DISTINCT object_id \
    FROM held \
    WHERE object_type = $2 AND relation = $3 \
    ORDER BY object_id";

impl PgPermissionService {
    #[must_use]
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

/// The one check body, on one connection: a pooled connection for `check`, the caller's
/// transaction connection for `check_on`. One body and one set of SQL constants, so the two
/// can never answer differently; `check_on` only also sees the caller's own uncommitted
/// tuples, as any read on that connection would.
async fn run_check(
    conn: &mut PgConnection,
    org: OrgId,
    subject: &Subject,
    relation: &Relation,
    object: &ObjectRef,
) -> Result<bool, PermError> {
    // The guest rules are decided by the shared policy layer, before any lookup.
    let path = policy::read_path(subject, object.object_type());
    if path == ReadPath::Deny {
        return Ok(false);
    }

    let direct: bool = sqlx::query_scalar(CHECK_DIRECT_SQL)
        .bind(org.as_uuid())
        .bind(object.object_type().as_str())
        .bind(object.id())
        .bind(relation.as_str())
        .bind(subject.kind().as_str())
        .bind(subject.id())
        .fetch_one(&mut *conn)
        .await
        .map_err(|err| PermError::storage(&err))?;
    if direct {
        return Ok(true);
    }

    match path {
        ReadPath::Deny => Ok(false),
        ReadPath::DirectAndParent => {
            if !policy::is_inherited(relation) {
                return Ok(false);
            }
            sqlx::query_scalar(CHECK_GUEST_PARENT_SQL)
                .bind(org.as_uuid())
                .bind(object.object_type().as_str())
                .bind(object.id())
                .bind(relation.as_str())
                .bind(subject.kind().as_str())
                .bind(subject.id())
                .bind(policy::MAX_DEPTH_I32)
                .fetch_one(&mut *conn)
                .await
                .map_err(|err| PermError::storage(&err))
        }
        ReadPath::Recursive => sqlx::query_scalar(CHECK_RECURSIVE_SQL)
            .bind(org.as_uuid())
            .bind(object.object_type().as_str())
            .bind(object.id())
            .bind(relation.as_str())
            .bind(subject.kind().as_str())
            .bind(subject.id())
            .bind(policy::INHERITED_RELATIONS)
            .bind(policy::MAX_DEPTH_I32)
            .fetch_one(&mut *conn)
            .await
            .map_err(|err| PermError::storage(&err)),
    }
}

/// The one listing body, on one connection: a pooled connection for `list_objects`, the
/// caller's transaction connection for `list_objects_on`. One body and one set of SQL
/// constants, so the two can never answer differently; `list_objects_on` only also sees the
/// caller's own uncommitted tuples, as any read on that connection would.
async fn run_list_objects(
    conn: &mut PgConnection,
    org: OrgId,
    subject: &Subject,
    relation: &Relation,
    object_type: &ObjectType,
) -> Result<Vec<Uuid>, PermError> {
    match policy::read_path(subject, object_type) {
        ReadPath::Deny => Ok(Vec::new()),
        ReadPath::DirectAndParent => {
            if !policy::is_inherited(relation) {
                sqlx::query_scalar(LIST_DIRECT_SQL)
                    .bind(org.as_uuid())
                    .bind(object_type.as_str())
                    .bind(relation.as_str())
                    .bind(subject.kind().as_str())
                    .bind(subject.id())
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(|err| PermError::storage(&err))
            } else {
                sqlx::query_scalar(LIST_GUEST_PARENT_SQL)
                    .bind(org.as_uuid())
                    .bind(object_type.as_str())
                    .bind(relation.as_str())
                    .bind(subject.kind().as_str())
                    .bind(subject.id())
                    .bind(policy::MAX_DEPTH_I32)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(|err| PermError::storage(&err))
            }
        }
        ReadPath::Recursive => sqlx::query_scalar(LIST_RECURSIVE_SQL)
            .bind(org.as_uuid())
            .bind(object_type.as_str())
            .bind(relation.as_str())
            .bind(subject.kind().as_str())
            .bind(subject.id())
            .bind(policy::INHERITED_RELATIONS)
            .bind(policy::MAX_DEPTH_I32)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| PermError::storage(&err)),
    }
}

/// The one shallow listing body, on one connection: a pooled connection for
/// `list_objects_shallow`, the caller's transaction connection for
/// `list_objects_shallow_on`. One body and one set of SQL constants, so the two can never
/// answer differently; the `_on` form only also sees the caller's own uncommitted tuples.
async fn run_list_objects_shallow(
    conn: &mut PgConnection,
    org: OrgId,
    subject: &Subject,
    relation: &Relation,
    object_type: &ObjectType,
) -> Result<Vec<Uuid>, PermError> {
    // Chat members hold direct tuples only (docs/chat.md). The walk would also expand every chat
    // and Space the person reaches into its assets, on each asset read, only to drop them.
    let chat = object_type.as_str() == "conversation" && !policy::is_inherited(relation);
    let path = match policy::read_path(subject, object_type) {
        ReadPath::Recursive if chat => ReadPath::DirectAndParent,
        path => path,
    };
    match path {
        ReadPath::Deny => Ok(Vec::new()),
        ReadPath::DirectAndParent => {
            if !policy::is_inherited(relation) {
                sqlx::query_scalar(LIST_DIRECT_SQL)
                    .bind(org.as_uuid())
                    .bind(object_type.as_str())
                    .bind(relation.as_str())
                    .bind(subject.kind().as_str())
                    .bind(subject.id())
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(|err| PermError::storage(&err))
            } else {
                sqlx::query_scalar(LIST_GUEST_PARENT_SHALLOW_SQL)
                    .bind(org.as_uuid())
                    .bind(object_type.as_str())
                    .bind(relation.as_str())
                    .bind(subject.kind().as_str())
                    .bind(subject.id())
                    .bind(policy::MAX_DEPTH_I32)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(|err| PermError::storage(&err))
            }
        }
        ReadPath::Recursive => sqlx::query_scalar(LIST_RECURSIVE_SHALLOW_SQL)
            .bind(org.as_uuid())
            .bind(object_type.as_str())
            .bind(relation.as_str())
            .bind(subject.kind().as_str())
            .bind(subject.id())
            .bind(policy::INHERITED_RELATIONS)
            .bind(policy::MAX_DEPTH_I32)
            .fetch_all(&mut *conn)
            .await
            .map_err(|err| PermError::storage(&err)),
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
            // One pooled connection for the whole check, released when it returns.
            let mut conn = self
                .pool
                .acquire()
                .await
                .map_err(|err| PermError::storage(&err))?;
            run_check(&mut conn, org, subject, relation, object).await
        })
    }

    fn check_on<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object: &'a ObjectRef,
    ) -> BoxFuture<'a, Result<bool, PermError>> {
        Box::pin(async move { run_check(conn, org, subject, relation, object).await })
    }

    fn list_objects<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        Box::pin(async move {
            // A denied read path answers without touching the pool, as it did when each
            // query fetched through the pool itself.
            if policy::read_path(subject, object_type) == ReadPath::Deny {
                return Ok(Vec::new());
            }
            // One pooled connection for the whole listing, released when it returns.
            let mut conn = self
                .pool
                .acquire()
                .await
                .map_err(|err| PermError::storage(&err))?;
            run_list_objects(&mut conn, org, subject, relation, object_type).await
        })
    }

    fn list_objects_on<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        Box::pin(async move { run_list_objects(conn, org, subject, relation, object_type).await })
    }

    fn list_objects_shallow<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        Box::pin(async move {
            // One pooled connection for the whole listing, released when it returns.
            let mut conn = self
                .pool
                .acquire()
                .await
                .map_err(|err| PermError::storage(&err))?;
            run_list_objects_shallow(&mut conn, org, subject, relation, object_type).await
        })
    }

    fn list_objects_shallow_on<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        Box::pin(async move {
            run_list_objects_shallow(conn, org, subject, relation, object_type).await
        })
    }
}
