//! Release readiness evaluation, review token issuance, and immutable snapshot confirmation.
use super::{
    can_read_item, emit_event, item_contributes_to_product,
    releases::{
        ConfirmReleaseRequest, RELEASE_SELECT, ReleaseAccess, ReleaseBlocker, ReleaseDetail,
        ReleaseReview, ReleaseRow, ReviewReleaseRequest, hydrate_release, load_release_access,
        require_release_manage,
    },
};
use crate::{Caller, Result, access, begin, conflict, db, invalid, parse_id, receipt::Receipt};
use sha2::{Digest, Sha256};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

struct EvaluatedItem {
    item_id: Uuid,
    item_key: String,
    item_title: String,
    item_version: i64,
    project_id: Option<Uuid>,
    project_name: Option<String>,
}

struct EvaluatedFeature {
    feature_id: Uuid,
    feature_name: String,
    feature_stage: String,
}

struct ReadinessEvaluation {
    blockers: Vec<ReleaseBlocker>,
    scope_hash: String,
    items: Vec<EvaluatedItem>,
    features: Vec<EvaluatedFeature>,
}

async fn evaluate_readiness(
    conn: &mut PgConnection,
    caller: &Caller,
    ra: &ReleaseAccess,
    release_id: Uuid,
) -> Result<ReadinessEvaluation> {
    let mut hasher = Sha256::new();
    hasher.update(caller.org_id.as_bytes());
    hasher.update(caller.user_id.as_bytes());
    hasher.update(release_id.as_bytes());
    hasher.update(ra.version.to_be_bytes());
    hasher.update(ra.name.as_bytes());
    hasher.update(ra.owner_id.as_bytes());
    hasher.update(ra.planned_on.as_deref().unwrap_or("").as_bytes());
    hasher.update(ra.notes.as_bytes());

    #[derive(sqlx::FromRow)]
    struct ReleaseItemCandidate {
        id: Uuid,
        key: String,
        title: String,
        version: i64,
        type_key: String,
        category: String,
        project_id: Option<Uuid>,
        project_name: Option<String>,
        project_state: Option<String>,
        project_version: Option<i64>,
    }
    let item_rows: Vec<ReleaseItemCandidate> = sqlx::query_as(
        "SELECT w.id, w.key, w.title, w.version, w.type_key, w.category, \
                w.project_id, p.name AS project_name, p.state AS project_state, p.version AS project_version \
         FROM release_items ri \
         JOIN tasks w ON w.org_id=ri.org_id AND w.id=ri.item_id \
         LEFT JOIN task_projects p ON p.org_id=w.org_id AND p.id=w.project_id \
         WHERE ri.org_id=$1 AND ri.release_id=$2 ORDER BY w.id",
    )
    .bind(caller.org_id)
    .bind(release_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;

    let mut blockers = Vec::new();
    let mut restricted = false;
    let mut items = Vec::with_capacity(item_rows.len());
    let mut feature_map: BTreeMap<Uuid, EvaluatedFeature> = BTreeMap::new();

    if item_rows.is_empty() {
        blockers.push(ReleaseBlocker {
            kind: "empty_scope".to_owned(),
            item_id: None,
            message: "Add at least one work item before confirming the release.".to_owned(),
        });
    }

    for ReleaseItemCandidate {
        id: item_id,
        key: item_key,
        title: item_title,
        version: item_version,
        type_key,
        category,
        project_id,
        project_name,
        project_state,
        project_version,
    } in item_rows
    {
        hasher.update(item_id.as_bytes());
        hasher.update(item_version.to_be_bytes());
        hasher.update(item_key.as_bytes());
        hasher.update(item_title.as_bytes());
        hasher.update(category.as_bytes());
        if let Some(pid) = project_id {
            hasher.update(pid.as_bytes());
        }
        hasher.update(project_version.unwrap_or(0).to_be_bytes());
        hasher.update(project_state.as_deref().unwrap_or("").as_bytes());

        let readable = can_read_item(&mut *conn, caller, item_id).await?;
        if !readable {
            // One generic blocker must not reveal the number of hidden rows.
            if restricted {
                continue;
            }
            restricted = true;
            blockers.push(ReleaseBlocker {
                kind: "restricted_access".to_owned(),
                item_id: None,
                message: "One or more release items are no longer accessible.".to_owned(),
            });
            continue;
        }
        if !item_contributes_to_product(&mut *conn, caller.org_id, ra.product_id, item_id).await? {
            blockers.push(ReleaseBlocker {
                kind: "out_of_scope".to_owned(),
                item_id: Some(item_id.to_string()),
                message: "This item no longer contributes to the release product.".to_owned(),
            });
        }
        if project_state.as_deref() == Some("archived") {
            blockers.push(ReleaseBlocker {
                kind: "archived_project".to_owned(),
                item_id: Some(item_id.to_string()),
                message: "This item belongs to an archived project.".to_owned(),
            });
        }
        if type_key == "epic" {
            blockers.push(ReleaseBlocker {
                kind: "epic_not_allowed".to_owned(),
                item_id: Some(item_id.to_string()),
                message: "Epics cannot be confirmed directly as release items.".to_owned(),
            });
        }
        if category != "done" {
            blockers.push(ReleaseBlocker {
                kind: "not_done".to_owned(),
                item_id: Some(item_id.to_string()),
                message: "Complete this work item before confirming the release.".to_owned(),
            });
        }

        let descendants: Vec<(Uuid, i64, String, Option<Uuid>)> = sqlx::query_as(
            "WITH RECURSIVE subtree(id, depth, path) AS (
                SELECT c.id, 1, ARRAY[c.id]
                FROM tasks c
                WHERE c.org_id=$1 AND c.parent_id=$2 AND NOT c.is_archived
                UNION ALL
                SELECT c.id, s.depth + 1, s.path || c.id
                FROM tasks c
                JOIN subtree s ON c.org_id=$1 AND c.parent_id=s.id
                WHERE NOT c.is_archived AND NOT (c.id = ANY(s.path)) AND s.depth < 16
             )
             SELECT t.id, t.version, t.category, t.parent_id
             FROM tasks t
             JOIN subtree s ON s.id=t.id
             WHERE t.org_id=$1
             ORDER BY t.id",
        )
        .bind(caller.org_id)
        .bind(item_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
        let mut node_ids = Vec::with_capacity(descendants.len() + 1);
        node_ids.push(item_id);
        let mut has_open_child = false;
        for (descendant_id, descendant_version, descendant_category, descendant_parent) in
            &descendants
        {
            node_ids.push(*descendant_id);
            hasher.update(b"descendant");
            hasher.update(descendant_id.as_bytes());
            hasher.update(descendant_version.to_be_bytes());
            hasher.update(descendant_category.as_bytes());
            if let Some(parent_id) = descendant_parent {
                hasher.update(parent_id.as_bytes());
            }
            if !matches!(descendant_category.as_str(), "done" | "declined") {
                has_open_child = true;
            }
        }
        if has_open_child {
            blockers.push(ReleaseBlocker {
                kind: "open_child".to_owned(),
                item_id: Some(item_id.to_string()),
                message: "Finish or decline all child items before confirming the release."
                    .to_owned(),
            });
        }

        let dependency_rows: Vec<(Uuid, Uuid, i64, String, bool)> = sqlx::query_as(
            "SELECT wr.source_id, t.id, t.version, t.category, t.is_archived
             FROM work_relations wr
             JOIN tasks t ON t.org_id=wr.org_id AND t.id=wr.target_id
             WHERE wr.org_id=$1 AND wr.kind='requires' AND wr.source_id = ANY($2)
             ORDER BY wr.source_id, t.id",
        )
        .bind(caller.org_id)
        .bind(&node_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
        let mut has_blocker_dep = false;
        for (source_id, target_id, target_version, target_category, target_archived) in
            dependency_rows
        {
            hasher.update(b"dep");
            hasher.update(source_id.as_bytes());
            hasher.update(target_id.as_bytes());
            hasher.update(target_version.to_be_bytes());
            hasher.update(target_category.as_bytes());
            hasher.update([target_archived as u8]);
            if !target_archived && !matches!(target_category.as_str(), "done" | "declined") {
                has_blocker_dep = true;
            }
        }
        if has_blocker_dep {
            blockers.push(ReleaseBlocker {
                kind: "blocked_dependency".to_owned(),
                item_id: Some(item_id.to_string()),
                message: "Resolve all blocking dependencies before confirming the release."
                    .to_owned(),
            });
        }

        let approval_rows: Vec<(Uuid, Uuid, Uuid, Uuid, i32, String, i64)> = sqlx::query_as(
            "SELECT al.item_id, al.id, al.request_id, al.request_step_id, al.revision, \
                    al.status, al.version \
             FROM work_approval_links al \
             WHERE al.org_id=$1 AND al.item_id = ANY($2) ORDER BY al.id",
        )
        .bind(caller.org_id)
        .bind(&node_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
        let mut has_blocked_approval = false;
        for (link_item, link_id, request_id, step_id, revision, status, link_version) in
            approval_rows
        {
            hasher.update(b"approval");
            hasher.update(link_item.as_bytes());
            hasher.update(link_id.as_bytes());
            hasher.update(request_id.as_bytes());
            hasher.update(step_id.as_bytes());
            hasher.update(revision.to_be_bytes());
            hasher.update(status.as_bytes());
            hasher.update(link_version.to_be_bytes());
            if status != "approved" {
                has_blocked_approval = true;
            }
        }
        if has_blocked_approval {
            blockers.push(ReleaseBlocker {
                kind: "blocked_approval".to_owned(),
                item_id: Some(item_id.to_string()),
                message: "Resolve approval gates before confirming the release.".to_owned(),
            });
        }

        let feat_rows: Vec<(Uuid, String, String, i64)> = sqlx::query_as(
            "SELECT f.id, f.name, f.stage, f.version \
             FROM work_features wf \
             JOIN features f ON f.org_id=wf.org_id AND f.id=wf.feature_id \
             WHERE wf.org_id=$1 AND wf.item_id=$2 AND f.product_id=$3 ORDER BY f.id",
        )
        .bind(caller.org_id)
        .bind(item_id)
        .bind(ra.product_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
        for (fid, fname, fstage, fver) in feat_rows {
            hasher.update(fid.as_bytes());
            hasher.update(fver.to_be_bytes());
            hasher.update(fname.as_bytes());
            hasher.update(fstage.as_bytes());
            feature_map.entry(fid).or_insert(EvaluatedFeature {
                feature_id: fid,
                feature_name: fname,
                feature_stage: fstage,
            });
        }
        let decision_ids: Vec<Uuid> = sqlx::query_scalar(
            "SELECT d.id FROM work_features wf \
             JOIN features f ON f.org_id=wf.org_id AND f.id=wf.feature_id \
             JOIN feature_decisions d ON d.org_id=f.org_id AND d.feature_id=f.id \
             WHERE wf.org_id=$1 AND wf.item_id=$2 AND f.product_id=$3 ORDER BY d.id",
        )
        .bind(caller.org_id)
        .bind(item_id)
        .bind(ra.product_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
        for did in decision_ids {
            hasher.update(did.as_bytes());
        }

        items.push(EvaluatedItem {
            item_id,
            item_key,
            item_title,
            item_version,
            project_id,
            project_name,
        });
    }

    let opp_rows: Vec<(Uuid, i64, String, Option<Uuid>)> = sqlx::query_as(
        "SELECT o.id, o.version, o.stage, ori.item_id \
         FROM opportunities o \
         LEFT JOIN opportunity_required_items ori ON ori.org_id=o.org_id AND ori.opportunity_id=o.id \
         WHERE o.org_id=$1 AND o.product_id=$2 AND o.stage NOT IN ('released','archived') \
         ORDER BY o.id, ori.item_id",
    )
    .bind(caller.org_id)
    .bind(ra.product_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db)?;
    for (oid, over, ostage, req_item) in opp_rows {
        hasher.update(oid.as_bytes());
        hasher.update(over.to_be_bytes());
        hasher.update(ostage.as_bytes());
        if let Some(ri) = req_item {
            hasher.update(ri.as_bytes());
        }
    }

    Ok(ReadinessEvaluation {
        blockers,
        scope_hash: hex::encode(hasher.finalize()),
        items,
        features: feature_map.into_values().collect(),
    })
}

pub async fn review_release(
    pool: &PgPool,
    caller: &Caller,
    release_id: Uuid,
    key: &str,
    input: ReviewReleaseRequest,
) -> Result<ReleaseReview> {
    if input.expected_version < 1 {
        return Err(invalid("/expectedVersion"));
    }
    let mut tx = begin(pool, caller, true).await?;
    let ra = load_release_access(&mut tx, caller, release_id, true).await?;
    require_release_manage(caller, &ra)?;
    let route = format!("/releases/{release_id}/review");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ReleaseReview>(&mut tx).await? {
        return Ok(saved);
    }
    if ra.status != "planned" || ra.version != input.expected_version {
        return Err(conflict());
    }
    let eval = evaluate_readiness(&mut tx, caller, &ra, release_id).await?;
    let is_ready = eval.blockers.is_empty();
    let review_token = if is_ready {
        let token = format!("rev_{}", Uuid::now_v7().simple());
        sqlx::query(
            "INSERT INTO release_reviews(id, org_id, release_id, actor_id, release_version, token, scope_hash, blocker_count)
             VALUES($1, $2, $3, $4, $5, $6, $7, 0)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(release_id)
        .bind(caller.user_id)
        .bind(ra.version)
        .bind(&token)
        .bind(&eval.scope_hash)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        Some(token)
    } else {
        None
    };
    let result = ReleaseReview {
        release_id: release_id.to_string(),
        version: ra.version,
        is_ready,
        blockers: eval.blockers,
        review_token,
    };
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}

pub async fn confirm_release(
    pool: &PgPool,
    caller: &Caller,
    release_id: Uuid,
    key: &str,
    input: ConfirmReleaseRequest,
) -> Result<ReleaseDetail> {
    if input.expected_version < 1 {
        return Err(invalid("/expectedVersion"));
    }
    if input.review_token.trim().is_empty() || input.review_token.len() > 128 {
        return Err(invalid("/reviewToken"));
    }
    let mut tx = begin(pool, caller, true).await?;
    let ra = load_release_access(&mut tx, caller, release_id, true).await?;
    require_release_manage(caller, &ra)?;
    // Process idempotent replay BEFORE rejecting an already-consumed token or released status (C03 #4).
    let route = format!("/releases/{release_id}/confirm");
    let receipt = Receipt::new(caller, &route, key, &input)?;
    if let Some(saved) = receipt.replay::<ReleaseDetail>(&mut tx).await? {
        for item_id in &saved.item_ids {
            access::item(&mut tx, caller, parse_id(item_id, "id")?, false).await?;
        }
        return Ok(saved);
    }
    if ra.status != "planned" || ra.version != input.expected_version {
        return Err(conflict());
    }
    let review: Option<(Uuid, Uuid, i64, String, i32, bool)> = sqlx::query_as(
        "SELECT id, actor_id, release_version, scope_hash, blocker_count, consumed_at IS NOT NULL
         FROM release_reviews
         WHERE org_id=$1 AND release_id=$2 AND token=$3 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(release_id)
    .bind(&input.review_token)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let Some((review_id, review_actor, review_ver, expected_hash, blocker_count, consumed)) =
        review
    else {
        return Err(conflict());
    };
    if review_actor != caller.user_id
        || review_ver != input.expected_version
        || blocker_count != 0
        || consumed
    {
        return Err(conflict());
    }

    let eval = evaluate_readiness(&mut tx, caller, &ra, release_id).await?;
    if !eval.blockers.is_empty() || eval.scope_hash != expected_hash {
        return Err(conflict());
    }

    sqlx::query(
        "UPDATE release_reviews SET consumed_at=now(), updated_at=now() WHERE org_id=$1 AND id=$2",
    )
    .bind(caller.org_id)
    .bind(review_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let (new_version, released_at_str): (i64, String) = sqlx::query_as(
        "UPDATE product_releases
         SET status='released', released_at=now(), version=version+1, updated_at=now()
         WHERE org_id=$1 AND id=$2
         RETURNING version, to_char(released_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .bind(caller.org_id)
    .bind(release_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    sqlx::query(
        "INSERT INTO release_snapshots(
            id, org_id, release_id, product_id, product_name, release_name, lead_id,
            planned_on, released_at, notes, release_version, confirmed_by
         )
         SELECT $1, org_id, id, product_id, $3, name, owner_id, planned_on, released_at, notes, version, $4
         FROM product_releases WHERE org_id=$2 AND id=$5",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(&ra.product_name)
    .bind(caller.user_id)
    .bind(release_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    let mut current_release_items = BTreeSet::new();
    for item in &eval.items {
        current_release_items.insert(item.item_id);
        sqlx::query(
            "INSERT INTO release_snapshot_items(
                id, org_id, release_id, item_id, item_key, item_title, item_version, project_id, project_name
             ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(release_id)
        .bind(item.item_id)
        .bind(&item.item_key)
        .bind(&item.item_title)
        .bind(item.item_version)
        .bind(item.project_id)
        .bind(&item.project_name)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    for feat in &eval.features {
        sqlx::query(
            "INSERT INTO release_snapshot_features(
                id, org_id, release_id, feature_id, feature_name, feature_stage
             ) VALUES($1,$2,$3,$4,$5,$6)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(release_id)
        .bind(feat.feature_id)
        .bind(&feat.feature_name)
        .bind(&feat.feature_stage)
        .execute(&mut *tx)
        .await
        .map_err(db)?;

        let decisions: Vec<(Uuid, String, String, Uuid)> = sqlx::query_as(
            "SELECT id, title, reason, actor_id FROM feature_decisions
             WHERE org_id=$1 AND feature_id=$2 ORDER BY id",
        )
        .bind(caller.org_id)
        .bind(feat.feature_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
        for (did, dtitle, dreason, dactor) in decisions {
            sqlx::query(
                "INSERT INTO release_snapshot_decisions(
                    id, org_id, release_id, decision_id, feature_id, title, reason, actor_id
                 ) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
                 ON CONFLICT (org_id, release_id, decision_id) DO NOTHING",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(release_id)
            .bind(did)
            .bind(feat.feature_id)
            .bind(dtitle)
            .bind(dreason)
            .bind(dactor)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
    }

    let all_product_released_items: BTreeSet<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT rsi.item_id \
         FROM release_snapshot_items rsi \
         JOIN release_snapshots rs ON rs.org_id=rsi.org_id AND rs.release_id=rsi.release_id \
         WHERE rsi.org_id=$1 AND rs.product_id=$2",
    )
    .bind(caller.org_id)
    .bind(ra.product_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?
    .into_iter()
    .collect();

    let opps: Vec<(Uuid, String, String, Option<Uuid>)> = sqlx::query_as(
        "SELECT id, problem, stage, resolved_release_id \
         FROM opportunities \
         WHERE org_id=$1 AND product_id=$2 AND stage <> 'archived' ORDER BY id",
    )
    .bind(caller.org_id)
    .bind(ra.product_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?;

    for (opp_id, problem, opp_stage, resolved_release_id) in opps {
        let req_items: Vec<Uuid> = sqlx::query_scalar(
            "SELECT item_id FROM opportunity_required_items WHERE org_id=$1 AND opportunity_id=$2",
        )
        .bind(caller.org_id)
        .bind(opp_id)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
        if req_items.is_empty() {
            continue;
        }
        let contributes_now = req_items
            .iter()
            .any(|id| current_release_items.contains(id));
        if !contributes_now {
            continue;
        }
        let all_covered = req_items
            .iter()
            .all(|id| all_product_released_items.contains(id));
        let newly_resolved =
            all_covered && resolved_release_id.is_none() && opp_stage != "released";
        if newly_resolved {
            sqlx::query(
                "UPDATE opportunities
                 SET stage='released', resolved_release_id=$3, version=version+1, updated_at=now()
                 WHERE org_id=$1 AND id=$2",
            )
            .bind(caller.org_id)
            .bind(opp_id)
            .bind(release_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        sqlx::query(
            "INSERT INTO release_snapshot_opportunities(id, org_id, release_id, opportunity_id, problem, was_resolved)
             VALUES($1, $2, $3, $4, $5, $6)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(release_id)
        .bind(opp_id)
        .bind(problem)
        .bind(newly_resolved)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    let sql =
        format!("SELECT {RELEASE_SELECT} FROM product_releases r WHERE r.org_id=$1 AND r.id=$2");
    let row: ReleaseRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(release_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    let result = hydrate_release(&mut tx, caller, row).await?;

    emit_event(
        &mut tx,
        caller.org_id,
        "release.confirmed",
        "release",
        release_id,
        serde_json::json!({
            "releaseId": release_id.to_string(),
            "productId": ra.product_id.to_string(),
            "version": new_version,
            "releasedAt": released_at_str,
        }),
    )
    .await?;
    caller
        .audit(
            &mut tx,
            "release.confirmed",
            "release",
            release_id,
            serde_json::json!({
                "productId": ra.product_id.to_string(),
                "version": new_version,
            }),
        )
        .await?;
    receipt.save(&mut tx, &result).await?;
    tx.commit().await.map_err(db)?;
    Ok(result)
}
