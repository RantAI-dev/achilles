//! Handlers that turn access-loss outbox rows into `user:{id}` hint frames. A frame is never
//! the decision: it carries only an asset or Space id (never a title), and the web re-reads the
//! open file and closes it on 403 or 404. Rows are claimed by the dispatcher after the deleting
//! transaction commits, so every frame goes out only after the commit.
//!
//! Recipients come from the tuples that remain after the delete. `created_at` cannot say who
//! was a member when the revocation landed, because `now()` is the start of a transaction: a
//! member whose transaction started after the deleting one but committed before it is missed
//! by a `created_at` cutoff, and one whose transaction started before it but committed after
//! the dispatch would wrongly pass it. So every person found stays a recipient, split in two:
//! those whose tuples on the path (all of them) were created before the outbox row are
//! *certain* and get the frame with its asset or Space id as before; the *uncertain* rest —
//! found only through a tuple created at or after the row — get a bare hint (`{}`, plus the
//! broad flag when it applies) that leaks no id. A person found by both a certain and an
//! uncertain path counts as certain. A direct grant names its person in the payload. A userset
//! grant (a group or team member list) and a removed `parent` tuple expand one level through
//! the tuples still present: members of the named set, or people of the named Space directly
//! or through a team/org userset on it. Deeper nesting is missed on purpose; the web's re-read
//! on return, reconnect and `resync` is the backstop, and a missed frame only delays the
//! close. Nobody outside those sets is framed, so a frame never tells a stranger that an asset
//! or Space exists. A chat's member list expands without its guests: a guest never expands a
//! userset (achilles-perm), so a chat grant gave them nothing and must not name the asset.
//!
//! Share-link openers ride along: the same deletion may have taken a link creator's right to
//! share (deactivation deletes their org tuples; a Space, team or group removal deletes the
//! tuple that let them share), and a person who opened the file only through that creator's
//! link holds no tuple this expansion can find. So the named principal, or the certain people
//! of a userset or Space deletion, also count as candidate creators: everyone with a use row
//! for one of their live links gets the frame with that link's asset id — an id they already
//! saw when they opened it. The frame stays a hint: the tab asks again by link id and only a
//! refusal closes it, so a creator who keeps sharing another way loses no viewer.

use achilles_db::BoxFuture;
use achilles_db::outbox::{ClaimedOutboxRow, Delivery, OutboxAggregateHandler, OutboxError};
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

/// The people of one Space: direct principals at any relation in
/// [`achilles_perm::SPACE_READ_RELATIONS`], plus members of any userset granting such a
/// relation on it (a team, the org, the Space itself), expanded one level. Each row carries
/// whether every tuple on its path predates the outbox row (`certain`). Binds: org, space,
/// relations, row id.
const SPACE_PEOPLE_SQL: &str = "SELECT subject_id, \
       created_at < (SELECT created_at FROM outbox_events WHERE id = $4) AS certain \
     FROM permission_tuples \
     WHERE org_id = $1 AND object_type = 'space' AND object_id = $2 \
       AND relation = ANY($3) AND subject_relation IS NULL \
       AND subject_type IN ('user', 'guest') \
     UNION ALL \
     SELECT p2.subject_id, \
       p1.created_at < (SELECT created_at FROM outbox_events WHERE id = $4) \
         AND p2.created_at < (SELECT created_at FROM outbox_events WHERE id = $4) AS certain \
     FROM permission_tuples p1 \
     JOIN permission_tuples p2 ON p2.org_id = $1 AND p2.object_type = p1.subject_type \
       AND p2.object_id = p1.subject_id AND p2.relation = p1.subject_relation \
       AND p2.subject_relation IS NULL AND p2.subject_type IN ('user', 'guest') \
     WHERE p1.org_id = $1 AND p1.object_type = 'space' AND p1.object_id = $2 \
       AND p1.relation = ANY($3) AND p1.subject_relation IS NOT NULL";

/// The user/guest members of one userset object at one relation: its direct members, plus
/// members inherited through one more userset hop — the members of a team or the org when
/// `space#member@team:T#member` / `@org#member` is how a member arrives (the deleted
/// `space#editor@space#member` of a lowered `default_access` reaches people exactly that
/// way, as [`SPACE_PEOPLE_SQL`] expands them). Each row is flagged certain when every tuple
/// on its path predates the outbox row.
const USERSET_MEMBERS_SQL: &str = "SELECT subject_id, \
       created_at < (SELECT created_at FROM outbox_events WHERE id = $5) AS certain \
     FROM permission_tuples \
     WHERE org_id = $1 AND object_type = $2 AND object_id = $3 AND relation = $4 \
       AND subject_relation IS NULL AND subject_type IN ('user', 'guest') \
       AND ($2 <> 'conversation' OR (subject_type = 'user' AND NOT EXISTS (\
           SELECT 1 FROM org_members om WHERE om.org_id = $1 \
             AND om.user_id = permission_tuples.subject_id AND om.role = 'guest'))) \
     UNION ALL \
     SELECT p2.subject_id, \
       p1.created_at < (SELECT created_at FROM outbox_events WHERE id = $5) \
         AND p2.created_at < (SELECT created_at FROM outbox_events WHERE id = $5) AS certain \
     FROM permission_tuples p1 \
     JOIN permission_tuples p2 ON p2.org_id = $1 AND p2.object_type = p1.subject_type \
       AND p2.object_id = p1.subject_id AND p2.relation = p1.subject_relation \
       AND p2.subject_relation IS NULL AND p2.subject_type IN ('user', 'guest') \
     WHERE p1.org_id = $1 AND p1.object_type = $2 AND p1.object_id = $3 AND p1.relation = $4 \
       AND p1.subject_relation IS NOT NULL";

/// The openers of the candidate creators' live links: one row per opener per asset. Live
/// means neither revoked nor expired, on an asset that is not trashed — a tab cannot be open
/// through any other link. The live-creator index bounds the scan to the candidates' live
/// links. Binds: org, creator ids.
const LINK_OPENERS_SQL: &str = "SELECT DISTINCT l.asset_id, u.user_id \
    FROM workspace_share_links l \
    JOIN workspace_share_link_uses u ON u.org_id = l.org_id AND u.link_id = l.id \
    JOIN workspace_assets a ON a.org_id = l.org_id AND a.id = l.asset_id \
    WHERE l.org_id = $1 AND l.created_by = ANY($2) \
      AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > now()) \
      AND a.trashed_at IS NULL \
    ORDER BY l.asset_id, u.user_id";

/// Routes `permission.revoked` rows (`permission_tuple` aggregate) to the people the deleted
/// tuple may have cut off.
pub struct PermissionRevokedHandler;

/// Routes `asset.trashed` rows (`asset_access` aggregate) to everyone who had access.
pub struct AssetTrashedHandler;

impl OutboxAggregateHandler for PermissionRevokedHandler {
    fn aggregate_type(&self) -> &'static str {
        "permission_tuple"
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

/// Whether a `permission.revoked` row names one principal in its payload.
fn is_principal_revocation(row: &ClaimedOutboxRow) -> bool {
    str_field(&row.payload, "subjectKind") == Some("principal")
}

/// Splits `(person, certain)` rows into the certain people and the uncertain rest. A person
/// found by both a certain and an uncertain path counts as certain.
fn partition(rows: Vec<(Uuid, bool)>) -> (Vec<Uuid>, Vec<Uuid>) {
    let mut certain: Vec<Uuid> = Vec::new();
    let mut uncertain: Vec<Uuid> = Vec::new();
    for (user, is_certain) in rows {
        if is_certain {
            certain.push(user);
        } else {
            uncertain.push(user);
        }
    }
    let certain_set: std::collections::HashSet<Uuid> = certain.iter().copied().collect();
    uncertain.retain(|user| !certain_set.contains(user));
    (certain, uncertain)
}

/// Frames the certain people with `data` and the uncertain rest with a bare hint (`{}`, plus
/// the broad flag when that group is wide): nobody is missed, and no id reaches a person who
/// may only have joined after the revocation.
fn framed_split(org: Uuid, certain: Vec<Uuid>, uncertain: Vec<Uuid>, data: Value) -> Vec<Delivery> {
    let mut deliveries = framed(org, certain, data);
    deliveries.extend(framed(org, uncertain, json!({})));
    deliveries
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

/// The `(person, asset)` pairs the main deliveries already frame with that asset id, so an
/// opener who also lost their own grant on it is framed once, not twice.
fn asset_framed(deliveries: &[Delivery]) -> std::collections::HashSet<(Uuid, Uuid)> {
    deliveries
        .iter()
        .filter_map(|delivery| {
            let asset = delivery.data.get("assetId")?.as_str()?;
            Some((delivery.user_id, Uuid::parse_str(asset).ok()?))
        })
        .collect()
}

/// Frames every opener of one candidate creator's live links with the link's asset id,
/// grouped by asset so `framed` dedups a person who opened the same file through two links
/// and flags a multi-person frame broad. The creators are the certain people of the row (the
/// named principal included): one whose tuples all predate it. An opener already framed with
/// the same asset id keeps that one frame.
async fn link_opener_deliveries(
    conn: &mut PgConnection,
    org: Uuid,
    creators: &[Uuid],
    already_framed: &std::collections::HashSet<(Uuid, Uuid)>,
) -> Result<Vec<Delivery>, OutboxError> {
    if creators.is_empty() {
        return Ok(Vec::new());
    }
    let rows: Vec<(Uuid, Uuid)> = sqlx::query_as(LINK_OPENERS_SQL)
        .bind(org)
        .bind(creators)
        .fetch_all(&mut *conn)
        .await?;
    let mut by_asset: std::collections::BTreeMap<Uuid, Vec<Uuid>> =
        std::collections::BTreeMap::new();
    for (asset_id, user_id) in rows {
        if !already_framed.contains(&(user_id, asset_id)) {
            by_asset.entry(asset_id).or_default().push(user_id);
        }
    }
    let mut deliveries = Vec::new();
    for (asset_id, users) in by_asset {
        deliveries.extend(framed(
            org,
            users,
            json!({ "assetId": asset_id.to_string() }),
        ));
    }
    Ok(deliveries)
}

/// Whether the revoked tuple's object can hold a share creator's standing: org membership,
/// an asset, Space, team or group grant. Any other object (a call, a room) cannot take the
/// right to share away, so its row frames no link opener.
fn object_can_affect_creator(payload: &Value) -> bool {
    matches!(
        str_field(payload, "objectType"),
        Some("org" | "asset" | "space" | "team" | "group")
    )
}

/// One delivery per person per row. The dispatcher stamps every delivery of a row with the
/// row id and the client drops a second frame bearing an id it already saw, so a person
/// framed twice by one row (their own grant and a link opener's, or two opened assets) would
/// lose the second frame silently. Several deliveries for one person collapse to the one
/// asset they all name, or to a bare hint when they name more (or a Space, or nothing);
/// `"broad"` survives from any merged delivery, and a bare collapse is broad when the row
/// frames more than one person.
fn coalesced(deliveries: Vec<Delivery>) -> Vec<Delivery> {
    let people: std::collections::HashSet<Uuid> = deliveries.iter().map(|d| d.user_id).collect();
    let several_people = people.len() > 1;
    let mut by_user: std::collections::BTreeMap<Uuid, Vec<Delivery>> =
        std::collections::BTreeMap::new();
    for delivery in deliveries {
        by_user.entry(delivery.user_id).or_default().push(delivery);
    }
    let mut out = Vec::with_capacity(by_user.len());
    for (user_id, mut mine) in by_user {
        if mine.len() == 1 {
            out.push(mine.remove(0));
            continue;
        }
        let broad = mine
            .iter()
            .any(|d| d.data.get("broad") == Some(&Value::Bool(true)));
        let assets: std::collections::BTreeSet<&str> = mine
            .iter()
            .filter_map(|d| d.data.get("assetId").and_then(Value::as_str))
            .collect();
        let all_asset = mine.iter().all(|d| d.data.get("assetId").is_some());
        let mut data = if all_asset && assets.len() == 1 {
            let asset = assets.iter().next().copied().unwrap_or_default();
            json!({ "assetId": asset })
        } else {
            json!({})
        };
        let insert_broad =
            broad || (data.as_object().is_some_and(|o| o.is_empty()) && several_people);
        match data.as_object_mut() {
            Some(object) if insert_broad => {
                object.insert("broad".to_owned(), Value::Bool(true));
            }
            _ => {}
        }
        let Some(first) = mine.first() else {
            continue;
        };
        out.push(Delivery {
            org_id: first.org_id,
            user_id,
            data,
        });
    }
    out
}

/// The one candidate creator a principal payload names, or none for another subject kind.
fn principal_creator(payload: &Value) -> Vec<Uuid> {
    match (
        str_field(payload, "subjectType"),
        uuid_field(payload, "subjectId"),
    ) {
        (Some("user" | "guest"), Some(user_id)) => vec![user_id],
        _ => Vec::new(),
    }
}

async fn userset_members(
    conn: &mut PgConnection,
    org: Uuid,
    row_id: Uuid,
    set_type: &str,
    set_id: Uuid,
    set_relation: &str,
) -> Result<Vec<(Uuid, bool)>, OutboxError> {
    Ok(sqlx::query_as(USERSET_MEMBERS_SQL)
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
) -> Result<Vec<(Uuid, bool)>, OutboxError> {
    Ok(sqlx::query_as(SPACE_PEOPLE_SQL)
        .bind(org)
        .bind(space_id)
        .bind(achilles_perm::SPACE_READ_RELATIONS)
        .bind(row_id)
        .fetch_all(&mut *conn)
        .await?)
}

/// Everyone with an access path to one asset: its owner, direct user/guest grantees, members of
/// any userset granted on it, and the people of its Space. Each row is flagged certain when
/// every tuple on its path predates the outbox row; the owner has no tuple and is certain.
async fn asset_people(
    conn: &mut PgConnection,
    org: Uuid,
    row_id: Uuid,
    asset_id: Uuid,
) -> Result<Vec<(Uuid, bool)>, OutboxError> {
    let row: Option<(Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT owner_id, space_id FROM workspace_assets WHERE org_id = $1 AND id = $2",
    )
    .bind(org)
    .bind(asset_id)
    .fetch_optional(&mut *conn)
    .await?;
    let mut users: Vec<(Uuid, bool)> = Vec::new();
    let mut space_id = None;
    if let Some((owner_id, asset_space)) = row {
        users.push((owner_id, true));
        space_id = asset_space;
    }
    users.extend(
        sqlx::query_as::<_, (Uuid, bool)>(
            "SELECT subject_id, \
               created_at < (SELECT created_at FROM outbox_events WHERE id = $3) AS certain \
             FROM permission_tuples \
             WHERE org_id = $1 AND object_type = 'asset' AND object_id = $2 \
               AND subject_relation IS NULL AND subject_type IN ('user', 'guest')",
        )
        .bind(org)
        .bind(asset_id)
        .bind(row_id)
        .fetch_all(&mut *conn)
        .await?,
    );
    users.extend(
        sqlx::query_as::<_, (Uuid, bool)>(
            "SELECT p2.subject_id, \
               p1.created_at < (SELECT created_at FROM outbox_events WHERE id = $3) \
                 AND p2.created_at < (SELECT created_at FROM outbox_events WHERE id = $3) \
                 AS certain \
             FROM permission_tuples p1 \
             JOIN permission_tuples p2 ON p2.org_id = $1 AND p2.object_type = p1.subject_type \
               AND p2.object_id = p1.subject_id AND p2.relation = p1.subject_relation \
               AND p2.subject_relation IS NULL AND p2.subject_type IN ('user', 'guest') \
             WHERE p1.org_id = $1 AND p1.object_type = 'asset' AND p1.object_id = $2 \
               AND p1.subject_relation IS NOT NULL \
               AND (p1.subject_type <> 'conversation' OR (p2.subject_type = 'user' \
                 AND NOT EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = $1 \
                   AND om.user_id = p2.subject_id AND om.role = 'guest')))",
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

/// The principal path: the payload names the person, so the frame itself needs no query.
/// The caller still runs the opener expansion for that person, which queries — so these
/// rows keep the dispatcher's savepoint like every other.
fn principal_deliveries(org: Uuid, payload: &Value) -> Vec<Delivery> {
    framed(org, principal_creator(payload), frame_data(payload))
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
    if is_principal_revocation(row) {
        let mut deliveries = principal_deliveries(org, payload);
        if object_can_affect_creator(payload) {
            let creators = principal_creator(payload);
            deliveries.extend(
                link_opener_deliveries(conn, org, &creators, &asset_framed(&deliveries)).await?,
            );
        }
        return Ok(coalesced(deliveries));
    }
    let rows = match (
        str_field(payload, "subjectKind"),
        str_field(payload, "objectType"),
    ) {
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
    let (certain, uncertain) = partition(rows);
    let data = frame_data(payload);
    let mut deliveries = framed_split(org, certain.clone(), uncertain, data);
    if object_can_affect_creator(payload) {
        deliveries
            .extend(link_opener_deliveries(conn, org, &certain, &asset_framed(&deliveries)).await?);
    }
    Ok(coalesced(deliveries))
}

async fn trashed_deliveries(
    conn: &mut PgConnection,
    row: &ClaimedOutboxRow,
) -> Result<Vec<Delivery>, OutboxError> {
    let Some(org) = row.org_id.or_else(|| uuid_field(&row.payload, "orgId")) else {
        tracing::warn!(outbox_id = %row.id, "asset.trashed row has no org; no frames");
        return Ok(Vec::new());
    };
    let (certain, uncertain) = partition(asset_people(conn, org, row.id, row.aggregate_id).await?);
    Ok(framed_split(
        org,
        certain,
        uncertain,
        json!({ "assetId": row.aggregate_id.to_string() }),
    ))
}
