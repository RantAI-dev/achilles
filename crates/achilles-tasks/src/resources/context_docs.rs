//! Context document references for product, project, and feature Docs tabs.
use crate::{
    Caller, Result, access, begin, catalog::features::load_feature_access, conflict, db, denied,
    invalid, parse_id, receipt::Receipt, resources::links::emit_event,
};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use std::collections::HashSet;
use uuid::Uuid;

const TS_FMT: &str = "YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextKind {
    Product,
    Project,
    Feature,
}

impl ContextKind {
    pub fn parse(raw: &str, field: &str) -> Result<Self> {
        match raw {
            "product" => Ok(Self::Product),
            "project" => Ok(Self::Project),
            "feature" => Ok(Self::Feature),
            _ => Err(invalid(field)),
        }
    }

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Product => "product",
            Self::Project => "project",
            Self::Feature => "feature",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewContextDocument {
    pub asset_id: String,
    #[serde(default)]
    pub revision_id: Option<String>,
    pub expected_version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchContextDocument {
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ContextDocumentRecord {
    pub id: String,
    pub context_kind: String,
    pub context_id: String,
    pub asset_id: String,
    pub revision_id: Option<String>,
    pub pinned: bool,
    pub source: String,
    pub via_feature: bool,
    pub is_direct: bool,
    pub feature_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextDocumentOutcome {
    pub document: ContextDocumentRecord,
    pub created: bool,
    pub context_version: i64,
}

#[derive(sqlx::FromRow)]
struct DocRow {
    id: String,
    context_kind: String,
    context_id: String,
    asset_id: String,
    revision_id: String,
    pinned: bool,
    created_at: String,
}

impl DocRow {
    fn into_record(self, source: &str, feature_id: Option<String>) -> ContextDocumentRecord {
        let revision_id = (!self.revision_id.is_empty()).then_some(self.revision_id);
        ContextDocumentRecord {
            id: self.id,
            context_kind: self.context_kind,
            context_id: self.context_id,
            asset_id: self.asset_id,
            revision_id,
            pinned: self.pinned,
            source: source.to_owned(),
            via_feature: source == "via_feature",
            is_direct: source == "direct",
            feature_id,
            created_at: self.created_at,
        }
    }
}

#[derive(sqlx::FromRow)]
struct FeatureDocRow {
    id: String,
    asset_id: String,
    revision_id: String,
    created_at: String,
    feature_id: String,
}

fn doc_fields() -> String {
    format!(
        "id::text, context_kind, context_id::text, asset_id::text, revision_id, pinned, \
         to_char(created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at"
    )
}

struct ContextAccess {
    version: i64,
    archived: bool,
    manager: bool,
}

async fn load_context_access(
    conn: &mut PgConnection,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    for_update: bool,
) -> Result<Option<ContextAccess>> {
    match kind {
        ContextKind::Project => {
            let lock = if for_update { " FOR UPDATE OF p" } else { "" };
            let sql = format!(
                "SELECT p.version, p.state <> 'active',
                        p.lead_id = $2 OR $3 OR (p.visibility <> 'private' AND EXISTS(
                            SELECT 1 FROM teams WHERE org_id = $1 AND id = p.owner_team_id AND lead_id = $2
                        ))
                 FROM task_projects p
                 WHERE p.org_id = $1 AND p.id = $5 AND {}{lock}",
                access::PROJECT_READ
            );
            let row: Option<(i64, bool, bool)> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
                .bind(caller.org_id)
                .bind(caller.user_id)
                .bind(caller.is_org_admin())
                .bind(caller.is_guest())
                .bind(context_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db)?;
            Ok(row.map(|(version, archived, manager)| ContextAccess {
                version,
                archived,
                manager,
            }))
        }
        ContextKind::Product => {
            let lock = if for_update { " FOR UPDATE OF p" } else { "" };
            let sql = format!(
                "SELECT p.version, p.is_archived, p.owner_id = $2 OR $3
                 FROM products p
                 WHERE p.org_id = $1 AND p.id = $5 AND {}{lock}",
                access::PRODUCT_READ
            );
            let row: Option<(i64, bool, bool)> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
                .bind(caller.org_id)
                .bind(caller.user_id)
                .bind(caller.is_org_admin())
                .bind(caller.is_guest())
                .bind(context_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(db)?;
            Ok(row.map(|(version, archived, manager)| ContextAccess {
                version,
                archived,
                manager,
            }))
        }
        ContextKind::Feature => match load_feature_access(conn, caller, context_id, for_update)
            .await
        {
            Ok(fa) => Ok(Some(ContextAccess {
                version: fa.version,
                archived: fa.product_archived,
                manager: !caller.is_guest()
                    && (fa.is_product_manager || fa.owner_id == caller.user_id),
            })),
            Err(err) if err.code() == achilles_core::error_codes::ErrorCode::NotFound => Ok(None),
            Err(err) => Err(err),
        },
    }
}

async fn check_context_access(
    conn: &mut PgConnection,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    write: bool,
) -> Result<i64> {
    let access = load_context_access(conn, caller, kind, context_id, write)
        .await?
        .ok_or_else(crate::missing)?;
    if write {
        if caller.is_guest() || !access.manager {
            return Err(denied());
        }
        if access.archived {
            return Err(conflict());
        }
    }
    Ok(access.version)
}

/// Returns whether the caller currently has write rights to manage documents on this context,
/// using a read-only check without taking row locks and propagating database errors.
pub async fn can_manage_context_documents(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
) -> Result<bool> {
    let mut tx = begin(pool, caller, false).await?;
    let access = load_context_access(&mut tx, caller, kind, context_id, false).await?;
    Ok(access.is_some_and(|a| !caller.is_guest() && a.manager && !a.archived))
}

async fn bump_context_version(
    conn: &mut PgConnection,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    expected_version: i64,
) -> Result<i64> {
    let sql = match kind {
        ContextKind::Product => {
            "UPDATE products SET version = version + 1, updated_at = now()
             WHERE org_id = $1 AND id = $2 AND version = $3"
        }
        ContextKind::Project => {
            "UPDATE task_projects SET version = version + 1, updated_at = now()
             WHERE org_id = $1 AND id = $2 AND version = $3"
        }
        ContextKind::Feature => {
            "UPDATE features SET version = version + 1, updated_at = now()
             WHERE org_id = $1 AND id = $2 AND version = $3"
        }
    };
    let result = sqlx::query(sql)
        .bind(caller.org_id)
        .bind(context_id)
        .bind(expected_version)
        .execute(&mut *conn)
        .await
        .map_err(db)?;
    if result.rows_affected() != 1 {
        return Err(conflict());
    }
    Ok(expected_version + 1)
}

async fn load_doc(
    conn: &mut PgConnection,
    org_id: Uuid,
    id: Uuid,
) -> Result<ContextDocumentRecord> {
    let sql = format!(
        "SELECT {} FROM work_context_documents WHERE org_id = $1 AND id = $2",
        doc_fields()
    );
    let row: DocRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(org_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?
        .ok_or_else(crate::missing)?;
    Ok(row.into_record("direct", None))
}

async fn direct_doc_for_update(
    conn: &mut PgConnection,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    link_id: Uuid,
) -> Result<DocRow> {
    let sql = format!(
        "SELECT {} FROM work_context_documents
         WHERE org_id = $1 AND context_kind = $2 AND context_id = $3 AND id = $4
         FOR UPDATE",
        doc_fields()
    );
    let row: Option<DocRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(kind.as_str())
        .bind(context_id)
        .bind(link_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?;
    row.ok_or_else(crate::missing)
}

/// Lists direct context documents plus, for a product, feature specifications as `via_feature`.
pub async fn list_context_documents(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
) -> Result<Vec<ContextDocumentRecord>> {
    let mut tx = begin(pool, caller, false).await?;
    let _ = check_context_access(&mut tx, caller, kind, context_id, false).await?;

    let sql = format!(
        "SELECT {} FROM work_context_documents
         WHERE org_id = $1 AND context_kind = $2 AND context_id = $3
         ORDER BY pinned DESC, id ASC",
        doc_fields()
    );
    let direct: Vec<DocRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(kind.as_str())
        .bind(context_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    let mut rows: Vec<ContextDocumentRecord> = direct
        .into_iter()
        .map(|row| row.into_record("direct", None))
        .collect();

    if kind == ContextKind::Product {
        let via_sql = format!(
            "SELECT d.id::text AS id, d.asset_id::text AS asset_id, d.revision_id,
                    to_char(d.created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
                    d.context_id::text AS feature_id
             FROM work_context_documents d
             JOIN features f ON f.org_id = d.org_id AND f.id = d.context_id
             WHERE d.org_id = $1 AND d.context_kind = 'feature' AND f.product_id = $2
             ORDER BY d.pinned DESC, d.id ASC"
        );
        let linked: Vec<FeatureDocRow> = sqlx::query_as(AssertSqlSafe(via_sql.as_str()))
            .bind(caller.org_id)
            .bind(context_id)
            .fetch_all(&mut *tx)
            .await
            .map_err(db)?;
        let mut seen = HashSet::new();
        for row in linked {
            let key = format!("{}|{}|{}", row.feature_id, row.asset_id, row.revision_id);
            if !seen.insert(key) {
                continue;
            }
            let revision_id = (!row.revision_id.is_empty()).then_some(row.revision_id);
            rows.push(ContextDocumentRecord {
                id: row.id,
                context_kind: kind.as_str().to_owned(),
                context_id: context_id.to_string(),
                asset_id: row.asset_id,
                revision_id,
                pinned: false,
                source: "via_feature".to_owned(),
                via_feature: true,
                is_direct: false,
                feature_id: Some(row.feature_id),
                created_at: row.created_at,
            });
        }

        let spec_sql = format!(
            "SELECT fd.id::text AS id, fd.source_id::text AS asset_id, fd.revision AS revision_id,
                    to_char(fd.created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
                    fd.feature_id::text AS feature_id
             FROM feature_documents fd
             JOIN features f ON f.org_id = fd.org_id AND f.id = fd.feature_id
             WHERE fd.org_id = $1 AND f.product_id = $2
             ORDER BY fd.id ASC"
        );
        let specs: Vec<FeatureDocRow> = sqlx::query_as(AssertSqlSafe(spec_sql.as_str()))
            .bind(caller.org_id)
            .bind(context_id)
            .fetch_all(&mut *tx)
            .await
            .map_err(db)?;
        let mut spec_seen = HashSet::new();
        for row in specs {
            let key = format!("{}|{}|{}", row.feature_id, row.asset_id, row.revision_id);
            if !spec_seen.insert(key.clone()) || seen.contains(&key) {
                continue;
            }
            let revision_id = (!row.revision_id.is_empty()).then_some(row.revision_id);
            rows.push(ContextDocumentRecord {
                id: row.id,
                context_kind: kind.as_str().to_owned(),
                context_id: context_id.to_string(),
                asset_id: row.asset_id,
                revision_id,
                pinned: false,
                source: "via_feature".to_owned(),
                via_feature: true,
                is_direct: false,
                feature_id: Some(row.feature_id),
                created_at: row.created_at,
            });
        }
    }

    Ok(rows)
}

/// Links a Workspace asset to a product, project, or feature context, bumping its version once.
pub async fn link_context_document(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    idempotency_key: Option<&str>,
    input: NewContextDocument,
) -> Result<ContextDocumentOutcome> {
    if input.expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }
    let asset_id = parse_id(&input.asset_id, "/assetId")?;
    let revision = match input.revision_id.as_deref().map(str::trim) {
        None | Some("") => String::new(),
        Some(value) => {
            if value.chars().count() > 120 || value.chars().any(char::is_control) {
                return Err(invalid("/revisionId"));
            }
            value.to_owned()
        }
    };
    let route = format!("/work-contexts/{}/{context_id}/documents", kind.as_str());
    let receipt = idempotency_key
        .map(|key| Receipt::new(caller, &route, key, &input))
        .transpose()?;

    let mut tx = begin(pool, caller, true).await?;
    // Replay runs after the context access check so revoked contexts fail closed.
    let current_version = check_context_access(&mut tx, caller, kind, context_id, true).await?;
    if let Some(ref saved_receipt) = receipt
        && let Some(saved) = saved_receipt
            .replay::<ContextDocumentOutcome>(&mut tx)
            .await?
    {
        return Ok(saved);
    }
    if current_version != input.expected_version {
        return Err(conflict());
    }

    let existing_sql = format!(
        "SELECT {} FROM work_context_documents
         WHERE org_id = $1 AND context_kind = $2 AND context_id = $3
           AND asset_id = $4 AND revision_id = $5",
        doc_fields()
    );
    let existing: Option<DocRow> = sqlx::query_as(AssertSqlSafe(existing_sql.as_str()))
        .bind(caller.org_id)
        .bind(kind.as_str())
        .bind(context_id)
        .bind(asset_id)
        .bind(&revision)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
    if let Some(row) = existing {
        let outcome = ContextDocumentOutcome {
            document: row.into_record("direct", None),
            created: false,
            context_version: current_version,
        };
        if let Some(ref r) = receipt {
            r.save(&mut tx, &outcome).await?;
        }
        tx.commit().await.map_err(db)?;
        return Ok(outcome);
    }

    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO work_context_documents (
            id, org_id, context_kind, context_id, asset_id, revision_id, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(kind.as_str())
    .bind(context_id)
    .bind(asset_id)
    .bind(&revision)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let next_version =
        bump_context_version(&mut tx, caller, kind, context_id, current_version).await?;
    caller
        .audit(
            &mut tx,
            "work.context_document_linked",
            "work_context_document",
            id,
            serde_json::json!({
                "contextKind": kind.as_str(),
                "contextId": context_id.to_string(),
                "assetId": asset_id.to_string(),
            }),
        )
        .await?;
    emit_event(
        &mut tx,
        caller.org_id,
        "work.context_document_linked",
        "work_context_document",
        id,
        serde_json::json!({
            "contextKind": kind.as_str(),
            "contextId": context_id.to_string(),
            "assetId": asset_id.to_string(),
        }),
    )
    .await?;
    let outcome = ContextDocumentOutcome {
        document: load_doc(&mut tx, caller.org_id, id).await?,
        created: true,
        context_version: next_version,
    };
    if let Some(ref r) = receipt {
        r.save(&mut tx, &outcome).await?;
    }
    tx.commit().await.map_err(db)?;
    Ok(outcome)
}

/// Fetches one direct context document link for source-ACL revalidation before mutation.
/// Checks context write access before looking up the link so non-managers get 403 without
/// probing whether a link id exists.
pub async fn get_context_document_for_write(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    link_id: Uuid,
) -> Result<ContextDocumentRecord> {
    let mut tx = begin(pool, caller, false).await?;
    let _ = check_context_access(&mut tx, caller, kind, context_id, true).await?;
    let sql = format!(
        "SELECT {} FROM work_context_documents
         WHERE org_id = $1 AND context_kind = $2 AND context_id = $3 AND id = $4",
        doc_fields()
    );
    let row: Option<DocRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(kind.as_str())
        .bind(context_id)
        .bind(link_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
    let row = row.ok_or_else(crate::missing)?;
    Ok(row.into_record("direct", None))
}

/// Pins or unpins a direct context document link.
pub async fn pin_context_document(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    link_id: Uuid,
    pinned: bool,
) -> Result<ContextDocumentRecord> {
    let mut tx = begin(pool, caller, true).await?;
    let _ = check_context_access(&mut tx, caller, kind, context_id, true).await?;
    let _ = direct_doc_for_update(&mut tx, caller, kind, context_id, link_id).await?;
    sqlx::query(
        "UPDATE work_context_documents SET pinned = $5, updated_at = now()
         WHERE org_id = $1 AND context_kind = $2 AND context_id = $3 AND id = $4",
    )
    .bind(caller.org_id)
    .bind(kind.as_str())
    .bind(context_id)
    .bind(link_id)
    .bind(pinned)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let action = if pinned {
        "work.context_document_pinned"
    } else {
        "work.context_document_unpinned"
    };
    caller
        .audit(
            &mut tx,
            action,
            "work_context_document",
            link_id,
            serde_json::json!({
                "contextKind": kind.as_str(),
                "contextId": context_id.to_string(),
                "pinned": pinned,
            }),
        )
        .await?;
    let document = load_doc(&mut tx, caller.org_id, link_id).await?;
    tx.commit().await.map_err(db)?;
    Ok(document)
}

/// Removes a direct context document link without touching the Workspace asset.
///
/// When `has_asset_access` is false (for example, the caller cannot view the Workspace file),
/// unlinking is still permitted if the linked file is already in Trash so context managers can
/// clean up stale links without needing Trash access; active unreadable files still return 404.
pub async fn unlink_context_document(
    pool: &PgPool,
    caller: &Caller,
    kind: ContextKind,
    context_id: Uuid,
    link_id: Uuid,
    has_asset_access: bool,
) -> Result<()> {
    let mut tx = begin(pool, caller, true).await?;
    let current_version = check_context_access(&mut tx, caller, kind, context_id, true).await?;
    let row = direct_doc_for_update(&mut tx, caller, kind, context_id, link_id).await?;
    if !has_asset_access {
        let asset_id = parse_id(&row.asset_id, "assetId")?;
        let is_trashed: Option<bool> = sqlx::query_scalar(
            "SELECT trashed_at IS NOT NULL FROM workspace_assets WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(asset_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
        if is_trashed != Some(true) {
            return Err(crate::missing());
        }
    }
    sqlx::query(
        "DELETE FROM work_context_documents
         WHERE org_id = $1 AND context_kind = $2 AND context_id = $3 AND id = $4",
    )
    .bind(caller.org_id)
    .bind(kind.as_str())
    .bind(context_id)
    .bind(link_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let _ = bump_context_version(&mut tx, caller, kind, context_id, current_version).await?;
    caller
        .audit(
            &mut tx,
            "work.context_document_unlinked",
            "work_context_document",
            link_id,
            serde_json::json!({
                "contextKind": kind.as_str(),
                "contextId": context_id.to_string(),
                "assetId": row.asset_id,
            }),
        )
        .await?;
    emit_event(
        &mut tx,
        caller.org_id,
        "work.context_document_unlinked",
        "work_context_document",
        link_id,
        serde_json::json!({
            "contextKind": kind.as_str(),
            "contextId": context_id.to_string(),
        }),
    )
    .await?;
    tx.commit().await.map_err(db)?;
    Ok(())
}
