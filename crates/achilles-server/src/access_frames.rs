//! Handlers that turn access-loss outbox rows into `user:{id}` hint frames. A frame is never
//! the decision: it carries only an asset or Space id (never a title), and the web re-reads the
//! open file and closes it on 403 or 404. Rows are claimed by the dispatcher after the deleting
//! transaction commits, so every frame goes out only after the commit.
//!
//! Recipients come from the tuples that remain after the delete, counting only memberships
//! that already existed when the revocation landed (`created_at` strictly before the outbox
//! row's own `created_at` — both are the deleting transaction's `now()`, so a tie is excluded:
//! rather no id than an id to a stranger who joined between the revocation and the dispatch).
//! A direct grant names its
//! person in the payload. A userset grant (a group or team member list) and a removed `parent`
//! tuple expand one level through the tuples still present: members of the named set, or people
//! of the named Space directly or through a team/org userset on it. Deeper nesting is missed on
//! purpose; the web's re-read on return, reconnect and `resync` is the backstop, and a missed
//! frame only delays the close. Nobody outside those sets is framed, so a frame never tells a
//! stranger that an asset or Space exists.

use achilles_db::BoxFuture;
use achilles_db::outbox::{ClaimedOutboxRow, Delivery, OutboxAggregateHandler, OutboxError};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

/// The people of one Space: direct principals at any relation in
/// [`achilles_perm::SPACE_READ_RELATIONS`], plus members of any userset granting such a
/// relation on it (a team, the org, the Space itself), expanded one level. Binds: org, space,
/// relations, row id.
const SPACE_PEOPLE_SQL: &str = "SELECT subject_id FROM permission_tuples \
     WHERE org_id = $1 AND object_type = 'space' AND object_id = $2 \
       AND relation = ANY($3) AND subject_relation IS NULL \
       AND subject_type IN ('user', 'guest') \
       AND created_at < (SELECT created_at FROM outbox_events WHERE id = $4) \
     UNION \
     SELECT p2.subject_id FROM permission_tuples p1 \
     JOIN permission_tuples p2 ON p2.org_id = $1 AND p2.object_type = p1.subject_type \
       AND p2.object_id = p1.subject_id AND p2.relation = p1.subject_relation \
       AND p2.subject_relation IS NULL AND p2.subject_type IN ('user', 'guest') \
       AND p2.created_at < (SELECT created_at FROM outbox_events WHERE id = $4) \
     WHERE p1.org_id = $1 AND p1.object_type = 'space' AND p1.object_id = $2 \
       AND p1.relation = ANY($3) AND p1.subject_relation IS NOT NULL \
       AND p1.created_at < (SELECT created_at FROM outbox_events WHERE id = $4)";

/// The direct user/guest members of one userset object at one relation, as of the row's landing.
const USERSET_MEMBERS_SQL: &str = "SELECT subject_id FROM permission_tuples \
     WHERE org_id = $1 AND object_type = $2 AND object_id = $3 AND relation = $4 \
       AND subject_relation IS NULL AND subject_type IN ('user', 'guest') \
       AND created_at < (SELECT created_at FROM outbox_events WHERE id = $5)";

/// Routes `permission.revoked` rows (`permission_tuple` aggregate) to the people the deleted
/// tuple may have cut off.
pub struct PermissionRevokedHandler;

/// Routes `asset.trashed` rows (`asset_access` aggregate) to everyone who had access.
pub struct AssetTrashedHandler;

impl OutboxAggregateHandler for PermissionRevokedHandler {
    fn aggregate_type(&self) -> &'static str {
        "permission_tuple"
    }

    // Read-only: only SELECTs over tuples that predate the row.
    fn in_savepoint(&self) -> bool {
        false
    }

    fn deliveries<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move { revoked_deliveries(conn, row).await })
    }
}

impl OutboxAggregateHandler for AssetTrashedHandler {
    fn aggregate_type(&self) -> &'static str {
        "asset_access"
    }

    // Read-only: only SELECTs over tuples that predate the row.
    fn in_savepoint(&self) -> bool {
        false
    }

    fn deliveries<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>> {
        Box::pin(async move { trashed_deliveries(conn, row).await })
    }
}

fn str_field<'a>(payload: &'a Value, field: &str) -> Option<&'a str> {
    payload.get(field).and_then(Value::as_str)
}

fn uuid_field(payload: &Value, field: &str) -> Option<Uuid> {
    str_field(payload, field).and_then(|text| Uuid::parse_str(text).ok())
}

/// One frame per person, sorted by user id so a large revocation is deterministic. When more
/// than one person is framed, every frame carries `"broad": true` — a plain flag, no count and
/// no names — so the web spreads its re-read over seconds instead of letting thousands of
/// people read inside a quarter second.
fn framed(org: Uuid, users: Vec<Uuid>, data: Value) -> Vec<Delivery> {
    let mut users: Vec<Uuid> = users.into_iter().collect();
    users.sort_unstable();
    users.dedup();
    let data = if users.len() > 1 {
        let mut object = data.as_object().cloned().unwrap_or_default();
        object.insert("broad".to_owned(), Value::Bool(true));
        Value::Object(object)
    } else {
        data
    };
    users
        .into_iter()
        .map(|user_id| Delivery {
            org_id: org,
            user_id,
            data: data.clone(),
        })
        .collect()
}

async fn userset_members(
    conn: &mut PgConnection,
    org: Uuid,
    row_id: Uuid,
    set_type: &str,
    set_id: Uuid,
    set_relation: &str,
) -> Result<Vec<Uuid>, OutboxError> {
    Ok(sqlx::query_scalar(USERSET_MEMBERS_SQL)
        .bind(org)
        .bind(set_type)
        .bind(set_id)
        .bind(set_relation)
        .bind(row_id)
        .fetch_all(&mut *conn)
        .await?)
}

async fn space_people(
    conn: &mut PgConnection,
    org: Uuid,
    row_id: Uuid,
    space_id: Uuid,
) -> Result<Vec<Uuid>, OutboxError> {
    Ok(sqlx::query_scalar(SPACE_PEOPLE_SQL)
        .bind(org)
        .bind(space_id)
        .bind(achilles_perm::SPACE_READ_RELATIONS)
        .bind(row_id)
        .fetch_all(&mut *conn)
        .await?)
}

/// Everyone with an access path to one asset: its owner, direct user/guest grantees, members of
/// any userset granted on it, and the people of its Space. Each person appears once.
async fn asset_people(
    conn: &mut PgConnection,
    org: Uuid,
    row_id: Uuid,
    asset_id: Uuid,
) -> Result<Vec<Uuid>, OutboxError> {
    let row: Option<(Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT owner_id, space_id FROM workspace_assets WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(asset_id)
    .fetch_optional(&mut *conn)
    .await?;
    let mut users: Vec<Uuid> = Vec::new();
    let mut space_id = None;
    if let Some((owner_id, asset_space)) = row {
        users.push(owner_id);
        space_id = asset_space;
    }
    users.extend(
        sqlx::query_scalar::<_, Uuid>(
            "SELECT subject_id FROM permission_tuples \
             WHERE org_id = $1 AND object_type = 'asset' AND object_id = $2 \
               AND subject_relation IS NULL AND subject_type IN ('user', 'guest') \
               AND created_at < (SELECT created_at FROM outbox_events WHERE id = $3)",
        )
        .bind(org)
        .bind(asset_id)
        .bind(row_id)
        .fetch_all(&mut *conn)
        .await?,
    );
    users.extend(
        sqlx::query_scalar::<_, Uuid>(
            "SELECT p2.subject_id FROM permission_tuples p1 \
             JOIN permission_tuples p2 ON p2.org_id = $1 AND p2.object_type = p1.subject_type \
               AND p2.object_id = p1.subject_id AND p2.relation = p1.subject_relation \
               AND p2.subject_relation IS NULL AND p2.subject_type IN ('user', 'guest') \
               AND p2.created_at < (SELECT created_at FROM outbox_events WHERE id = $3) \
             WHERE p1.org_id = $1 AND p1.object_type = 'asset' AND p1.object_id = $2 \
               AND p1.subject_relation IS NOT NULL \
               AND p1.created_at < (SELECT created_at FROM outbox_events WHERE id = $3)",
        )
        .bind(org)
        .bind(asset_id)
        .bind(row_id)
        .fetch_all(&mut *conn)
        .await?,
    );
    if let Some(space_id) = space_id {
        users.extend(space_people(conn, org, row_id, space_id).await?);
    }
    Ok(users)
}

/// The frame data one revocation carries: the asset id, the Space id, or nothing for a
/// team/group/org change (the web re-reads its open file on any of the three).
fn frame_data(payload: &Value) -> Value {
    match (
        str_field(payload, "objectType"),
        uuid_field(payload, "objectId"),
    ) {
        (Some("asset"), Some(object_id)) => json!({ "assetId": object_id.to_string() }),
        (Some("space"), Some(object_id)) => json!({ "spaceId": object_id.to_string() }),
        _ => json!({}),
    }
}

async fn revoked_deliveries(
    conn: &mut PgConnection,
    row: &ClaimedOutboxRow,
) -> Result<Vec<Delivery>, OutboxError> {
    let payload = &row.payload;
    let Some(org) = row.org_id.or_else(|| uuid_field(payload, "orgId")) else {
        tracing::warn!(outbox_id = %row.id, "permission.revoked row has no org; no frames");
        return Ok(Vec::new());
    };
    let users = match (
        str_field(payload, "subjectKind"),
        str_field(payload, "objectType"),
    ) {
        (Some("principal"), _) => match (
            str_field(payload, "subjectType"),
            uuid_field(payload, "subjectId"),
        ) {
            (Some("user" | "guest"), Some(user_id)) => vec![user_id],
            _ => Vec::new(),
        },
        (Some("userset"), _) => match (
            str_field(payload, "subjectType"),
            uuid_field(payload, "subjectId"),
            str_field(payload, "subjectRelation"),
        ) {
            (Some(set_type), Some(set_id), Some(set_relation)) => {
                userset_members(conn, org, row.id, set_type, set_id, set_relation).await?
            }
            _ => Vec::new(),
        },
        (Some("object"), Some("asset")) => match (
            str_field(payload, "subjectType"),
            uuid_field(payload, "subjectId"),
        ) {
            (Some("space"), Some(space_id)) => space_people(conn, org, row.id, space_id).await?,
            _ => Vec::new(),
        },
        _ => Vec::new(),
    };
    Ok(framed(org, users, frame_data(payload)))
}

async fn trashed_deliveries(
    conn: &mut PgConnection,
    row: &ClaimedOutboxRow,
) -> Result<Vec<Delivery>, OutboxError> {
    let Some(org) = row.org_id.or_else(|| uuid_field(&row.payload, "orgId")) else {
        tracing::warn!(outbox_id = %row.id, "asset.trashed row has no org; no frames");
        return Ok(Vec::new());
    };
    let users = asset_people(conn, org, row.id, row.aggregate_id).await?;
    Ok(framed(
        org,
        users,
        json!({ "assetId": row.aggregate_id.to_string() }),
    ))
}
