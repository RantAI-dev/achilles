use super::common::{Env, error_code};
use achilles_core::OrgRole;
use axum::http::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;

#[tokio::test]
async fn item3_kr_metrics_and_observations_require_goal_edit_and_refuse_closed_goal() {
    let env = Env::new().await;
    let kr_owner = env.invite("kr-owner@acme.test", OrgRole::Member).await;
    let metric_owner = env.invite("metric-owner@acme.test", OrgRole::Member).await;
    let reader = env.invite("reader@acme.test", OrgRole::Member).await;

    let (st, priv_prod) = env
        .post(
            &env.owner,
            "/v1/products",
            json!({
                "name": "Secret Prod",
                "vision": "",
                "audience": "",
                "visibility": "private",
                "ownerId": env.owner.id,
                "memberIds": []
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, priv_goal) = env
        .post(
            &env.owner,
            "/v1/goals",
            json!({
                "title": "Secret Goal",
                "periodLabel": "2026-Q4",
                "startsOn": "2026-10-01",
                "endsOn": "2026-12-31",
                "status": "active",
                "keyResults": [{ "title": "Private KR" }],
                "productIds": [priv_prod["id"]]
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let priv_kr_id = priv_goal["keyResults"][0]["id"].as_str().unwrap();

    let (st, pub_goal) = env
        .post(
            &env.owner,
            "/v1/goals",
            json!({
                "title": "Company Goal",
                "periodLabel": "2026-Q4",
                "startsOn": "2026-10-01",
                "endsOn": "2026-12-31",
                "status": "active",
                "keyResults": [{ "title": "Public KR", "ownerId": kr_owner.id }]
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let pub_goal_id = pub_goal["id"].as_str().unwrap();
    let pub_kr_id = pub_goal["keyResults"][0]["id"].as_str().unwrap();

    // Unreadable goal -> 404 not_found.
    let (st, body) = env
        .post(
            &reader,
            "/v1/metrics",
            json!({
                "name": "Hidden KR metric",
                "unit": "number",
                "direction": "higher_is_better",
                "baseline": 0.0,
                "target": 10.0,
                "keyResultId": priv_kr_id
            }),
        )
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(error_code(&body), "not_found");

    // Readable goal: neither KR owner nor reader may add a metric to a KR (goal edit right required).
    for non_editor in [&kr_owner, &reader] {
        let (st, body) = env
            .post(
                non_editor,
                "/v1/metrics",
                json!({
                    "name": "Unauthorized KR metric",
                    "unit": "number",
                    "direction": "higher_is_better",
                    "baseline": 0.0,
                    "target": 10.0,
                    "keyResultId": pub_kr_id
                }),
            )
            .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
        assert_eq!(error_code(&body), "permission_denied");
    }

    // Goal owner creates metric assigned to a distinct metric_owner.
    let (st, metric) = env
        .post(
            &env.owner,
            "/v1/metrics",
            json!({
                "name": "Latency",
                "unit": "number",
                "direction": "lower_is_better",
                "baseline": 500.0,
                "target": 200.0,
                "ownerId": metric_owner.id,
                "keyResultId": pub_kr_id
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let metric_id = metric["id"].as_str().unwrap();

    // KR owner (does not own goal or metric) CAN record progress.
    let (st, obs_kr) = env
        .post(
            &kr_owner,
            &format!("/v1/metrics/{metric_id}/observations"),
            json!({ "value": 300.0, "observedOn": "2026-12-09" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let obs_kr_id = obs_kr["id"].as_str().unwrap();

    // Metric owner (does not own goal or KR) CAN record progress / corrections.
    let (st, obs_metric) = env
        .post(
            &metric_owner,
            &format!("/v1/metrics/{metric_id}/observations"),
            json!({ "value": 250.0, "observedOn": "2026-12-10", "supersedesId": obs_kr_id }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let obs_id = obs_metric["id"].as_str().unwrap();

    // Plain reader without a role gets 403 permission_denied.
    let (st, body) = env
        .post(
            &reader,
            &format!("/v1/metrics/{metric_id}/observations"),
            json!({ "value": 240.0, "observedOn": "2026-12-10" }),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(error_code(&body), "permission_denied");

    // Close the goal.
    assert_eq!(
        env.patch(
            &env.owner,
            &format!("/v1/goals/{pub_goal_id}"),
            json!({ "expectedVersion": 1, "status": "closed" }),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Goal update, new KR metric, and recording/correcting observations on closed goal all fail with 409 conflict.
    let (st, body) = env
        .patch(
            &env.owner,
            &format!("/v1/goals/{pub_goal_id}"),
            json!({ "expectedVersion": 2, "title": "Edited" }),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "conflict");

    let (st, body) = env
        .post(
            &env.owner,
            "/v1/metrics",
            json!({
                "name": "Closed goal metric",
                "unit": "number",
                "direction": "higher_is_better",
                "baseline": 0.0,
                "target": 10.0,
                "keyResultId": pub_kr_id
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "conflict");

    for actor in [&kr_owner, &metric_owner, &env.owner] {
        let (st, body) = env
            .post(
                actor,
                &format!("/v1/metrics/{metric_id}/observations"),
                json!({ "value": 150.0, "observedOn": "2026-12-11", "supersedesId": obs_id }),
            )
            .await;
        assert_eq!(st, StatusCode::CONFLICT);
        assert_eq!(error_code(&body), "conflict");
    }

    // Reader without a role still gets 403 on a closed goal.
    let (st, body) = env
        .post(
            &reader,
            &format!("/v1/metrics/{metric_id}/observations"),
            json!({ "value": 150.0, "observedOn": "2026-12-11" }),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(error_code(&body), "permission_denied");
    env.finish().await;
}

#[tokio::test]
async fn item4_deliverables_and_handover_require_no_open_subtasks() {
    let env = Env::new().await;
    let admin = env.invite("admin@acme.test", OrgRole::Admin).await;

    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "SUB",
                "name": "Subtasks",
                "description": "",
                "color": "#2563eb",
                "visibility": "company",
                "leadId": env.owner.id,
                "ownerTeamId": null,
                "memberIds": [],
                "targetOn": null
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let proj_id = proj["id"].as_str().unwrap();

    let (st, story) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Story",
                "typeKey": "story",
                "projectId": proj_id,
                "teamId": null,
                "parentId": null,
                "assigneeId": env.owner.id,
                "priority": "medium",
                "startOn": null,
                "dueOn": null,
                "publishOn": null,
                "productIds": [],
                "featureIds": [],
                "fieldValues": {}
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let story_id = story["id"].as_str().unwrap();

    let (st, sub) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Subtask",
                "typeKey": "subtask",
                "projectId": proj_id,
                "teamId": null,
                "parentId": story_id,
                "assigneeId": env.owner.id,
                "priority": "medium",
                "startOn": null,
                "dueOn": null,
                "publishOn": null,
                "productIds": [],
                "featureIds": [],
                "fieldValues": {}
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let sub_id = sub["id"].as_str().unwrap();

    // Finish subtask (in_progress -> in_review -> done), then finish story -> deliverableDone == 1.
    for (ver, cat) in [(1, "in_progress"), (2, "in_review"), (3, "done")] {
        assert_eq!(
            env.post(
                &env.owner,
                &format!("/v1/work-items/{sub_id}/transition"),
                json!({ "expectedVersion": ver, "category": cat }),
            )
            .await
            .0,
            StatusCode::OK
        );
    }
    for (ver, cat) in [(1, "in_progress"), (2, "in_review"), (3, "done")] {
        assert_eq!(
            env.post(
                &env.owner,
                &format!("/v1/work-items/{story_id}/transition"),
                json!({ "expectedVersion": ver, "category": cat }),
            )
            .await
            .0,
            StatusCode::OK
        );
    }
    let (_, controls) = env
        .get(&env.owner, &format!("/v1/projects/{proj_id}/controls"))
        .await;
    assert_eq!(controls["deliverableTotal"], 1);
    assert_eq!(controls["deliverableDone"], 1);
    assert_eq!(controls["health"], "complete");

    // Reopen subtask -> story stays done, deliverableDone drops to 0, handover fails with 409!
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{sub_id}/transition"),
            json!({ "expectedVersion": 4, "category": "in_review", "reason": "Regression" }),
        )
        .await
        .0,
        StatusCode::OK
    );
    let (_, story_now) = env
        .get(&env.owner, &format!("/v1/work-items/{story_id}"))
        .await;
    assert_eq!(story_now["category"], "done");
    let (_, controls) = env
        .get(&env.owner, &format!("/v1/projects/{proj_id}/controls"))
        .await;
    assert_eq!(controls["deliverableTotal"], 1);
    assert_eq!(controls["deliverableDone"], 0);
    assert_ne!(controls["health"], "complete");

    let handover_body = json!({
        "recipientId": admin.id,
        "summary": "Done",
        "proof": "Proof",
        "riskAcceptanceNote": null,
        "reviewOn": null
    });
    let (st, body) = env
        .post(
            &env.owner,
            &format!("/v1/projects/{proj_id}/handovers"),
            handover_body.clone(),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "conflict");

    // Mark subtask done -> submit handover -> reopen subtask -> accept handover fails 409!
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{sub_id}/transition"),
            json!({ "expectedVersion": 5, "category": "done" }),
        )
        .await
        .0,
        StatusCode::OK
    );
    let (st, ho) = env
        .post(
            &env.owner,
            &format!("/v1/projects/{proj_id}/handovers"),
            handover_body,
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let ho_id = ho["id"].as_str().unwrap();

    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{sub_id}/transition"),
            json!({ "expectedVersion": 6, "category": "in_review", "reason": "Found regression" }),
        )
        .await
        .0,
        StatusCode::OK
    );
    let (st, body) = env
        .post(
            &admin,
            &format!("/v1/handovers/{ho_id}/decide"),
            json!({ "expectedVersion": 1, "decision": "accept", "reason": null }),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "conflict");
    env.finish().await;
}


#[tokio::test]
async fn item7_replayed_create_initiative_rechecks_access() {
    let env = Env::new().await;
    let member = env.invite("member@acme.test", OrgRole::Member).await;

    let (st, priv_prod) = env
        .post(
            &env.owner,
            "/v1/products",
            json!({
                "name": "Revoked Prod",
                "vision": "",
                "audience": "",
                "visibility": "private",
                "ownerId": env.owner.id,
                "memberIds": [member.id]
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let prod_id = priv_prod["id"].as_str().unwrap();

    let key = Uuid::now_v7().to_string();
    let body = json!({
        "title": "Private Initiative",
        "ownerId": env.owner.id,
        "status": "active",
        "productIds": [prod_id]
    });
    let (st, created) = env
        .req(
            &member,
            "POST",
            "/v1/initiatives",
            Some(body.clone()),
            Some(&key),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    assert!(created["id"].as_str().is_some());

    // Owner revokes member from the private product.
    assert_eq!(
        env.patch(
            &env.owner,
            &format!("/v1/products/{prod_id}"),
            json!({ "expectedVersion": 1, "changes": { "memberIds": [] } }),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Replaying the same create_initiative request now returns 404 not_found.
    let (st, replay_body) = env
        .req(&member, "POST", "/v1/initiatives", Some(body), Some(&key))
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(error_code(&replay_body), "not_found");
    env.finish().await;
}

#[tokio::test]
async fn item8_superseded_observation_excluded_from_latest_value_and_kr_status() {
    let env = Env::new().await;

    let (st, goal) = env
        .post(
            &env.owner,
            "/v1/goals",
            json!({
                "title": "Conversion",
                "periodLabel": "2026-Q4",
                "startsOn": "2026-10-01",
                "endsOn": "2026-12-31",
                "status": "active",
                "keyResults": [{ "title": "Reach 50%" }]
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let goal_id = goal["id"].as_str().unwrap();
    let kr_id = goal["keyResults"][0]["id"].as_str().unwrap();

    let (st, metric) = env
        .post(
            &env.owner,
            "/v1/metrics",
            json!({
                "name": "Signup conversion",
                "unit": "proportion_percent",
                "direction": "higher_is_better",
                "baseline": 10.0,
                "target": 50.0,
                "keyResultId": kr_id
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let metric_id = metric["id"].as_str().unwrap();

    // Mistaken observation on a later date that looks "met".
    let (st, wrong) = env
        .post(
            &env.owner,
            &format!("/v1/metrics/{metric_id}/observations"),
            json!({ "value": 80.0, "observedOn": "2026-12-20" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let wrong_id = wrong["id"].as_str().unwrap();

    // Correction supersedes it with an earlier observedOn and a missed value.
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/metrics/{metric_id}/observations"),
            json!({ "value": 20.0, "observedOn": "2026-12-10", "supersedesId": wrong_id }),
        )
        .await
        .0,
        StatusCode::CREATED
    );

    let (st, metric_now) = env
        .get(&env.owner, &format!("/v1/metrics/{metric_id}"))
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(metric_now["latestValue"], 20.0);
    assert_eq!(metric_now["latestObservedOn"], "2026-12-10");
    assert_eq!(metric_now["status"], "missed");

    let (st, goal_now) = env.get(&env.owner, &format!("/v1/goals/{goal_id}")).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(goal_now["keyResults"][0]["outcomeStatus"], "missed");
    assert_eq!(goal_now["outcomeStatus"], "missed");
    env.finish().await;
}
