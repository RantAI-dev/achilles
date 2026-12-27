use super::common::{Env, error_code};
use achilles_auth::OrgRole;
use axum::http::StatusCode;
use serde_json::{Value, json};

#[tokio::test]
async fn item2_delete_team_detaches_work_and_blocks_open_requests() {
    let env = Env::new().await;
    let lead = env.invite("lead@acme.test", OrgRole::Member).await;
    let teammate = env.invite("teammate@acme.test", OrgRole::Member).await;
    let outsider = env.invite("outsider@acme.test", OrgRole::Member).await;

    let (st, team) = env
        .post(
            &env.owner,
            "/v1/teams",
            json!({
                "handle": "platform",
                "name": "Platform",
                "description": "",
                "leadId": lead.id,
                "memberIds": [lead.id, teammate.id],
                "autoSpace": false
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let team_id = team["id"].as_str().unwrap();

    // Team-visibility project owned by this team.
    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "PLT",
                "name": "Platform Core",
                "description": "",
                "color": "#2563eb",
                "visibility": "team",
                "leadId": lead.id,
                "ownerTeamId": team_id,
                "memberIds": [],
                "targetOn": null
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let proj_id = proj["id"].as_str().unwrap();

    // Work item assigned to this team.
    let (st, item) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Team task",
                "typeKey": "task",
                "projectId": proj_id,
                "teamId": team_id,
                "parentId": null,
                "assigneeId": lead.id,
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
    let item_id = item["id"].as_str().unwrap();
    let item_ver_before = item["version"].as_i64().unwrap();

    // Active roster link + ended roster link (both have participants & roster history).
    let (st, prod) = env
        .post(
            &env.owner,
            "/v1/products",
            json!({
                "name": "Platform Prod",
                "vision": "",
                "audience": "",
                "visibility": "company",
                "ownerId": env.owner.id,
                "memberIds": []
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let prod_id = prod["id"].as_str().unwrap();

    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/projects/{proj_id}/teams"),
            json!({
                "teamId": team_id,
                "responsibility": "Owner",
                "contactId": lead.id,
                "participants": [{ "userId": lead.id, "roleLabel": "Lead" }]
            }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/products/{prod_id}/teams"),
            json!({
                "teamId": team_id,
                "responsibility": "Support",
                "contactId": lead.id,
                "participants": [{ "userId": lead.id, "roleLabel": "Lead" }]
            }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.delete(
            &env.owner,
            &format!("/v1/products/{prod_id}/teams/{team_id}?expectedVersion=1"),
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );

    // Open work request routed to the team blocks delete with 409 team_has_open_requests.
    let (st, open_req) = env
        .post(
            &outsider,
            "/v1/work-requests",
            json!({
                "title": "Need cluster quota",
                "description": "",
                "projectId": null,
                "destinationTeamId": team_id,
                "priority": "medium",
                "sourceKind": null,
                "sourceId": null
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let open_req_id = open_req["id"].as_str().unwrap();

    let (st, body) = env
        .delete(&env.owner, &format!("/v1/teams/{team_id}"))
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "team_has_open_requests");

    // Decline the work request -> now finished.
    assert_eq!(
        env.post(
            &lead,
            &format!("/v1/work-requests/{open_req_id}/decide"),
            json!({
                "expectedVersion": 1,
                "decision": "decline",
                "assigneeId": null,
                "projectId": null,
                "destinationTeamId": null,
                "priority": null,
                "reason": "Out of scope",
                "duplicateOfId": null
            }),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Pending approval step referencing the team (on a request with no destinationTeamId) blocks 409!
    let (st, svc_req) = env
        .post(
            &outsider,
            "/v1/requests",
            json!({
                "serviceId": "time_off",
                "title": "PTO",
                "description": "",
                "projectId": null,
                "destinationTeamId": null,
                "approvers": [{ "name": "Team review", "approverId": null, "teamId": team_id }]
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let svc_req_id = svc_req["id"].as_str().unwrap();
    let step_id = svc_req["steps"][0]["id"].as_str().unwrap();

    let (st, body) = env
        .delete(&env.owner, &format!("/v1/teams/{team_id}"))
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "team_has_open_requests");

    // Approve the step (time_off has fulfillment_mode='none' -> immediately resolved/finished).
    assert_eq!(
        env.post(
            &lead,
            &format!("/v1/requests/{svc_req_id}/decisions"),
            json!({
                "stepId": step_id,
                "expectedVersion": 1,
                "decision": "approve",
                "reason": "Approved"
            }),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Now delete succeeds with 204!
    assert_eq!(
        env.delete(&env.owner, &format!("/v1/teams/{team_id}"))
            .await
            .0,
        StatusCode::NO_CONTENT
    );

    // Project ownerTeamId cleared; visibility='team' does NOT broaden access to outsider or former member.
    let (st, proj_after) = env.get(&lead, "/v1/projects").await;
    assert_eq!(st, StatusCode::OK);
    let p = proj_after["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"].as_str() == Some(proj_id))
        .unwrap();
    assert_eq!(p["ownerTeamId"], Value::Null);
    assert!(p["version"].as_i64().unwrap() > 1);
    assert_eq!(
        env.get(&outsider, &format!("/v1/projects/{proj_id}/controls"))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        env.get(&teammate, &format!("/v1/projects/{proj_id}/controls"))
            .await
            .0,
        StatusCode::NOT_FOUND
    );

    // Work item teamId cleared, version bumped, and history recorded.
    let (st, item_after) = env.get(&lead, &format!("/v1/work-items/{item_id}")).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(item_after["teamId"], Value::Null);
    assert_eq!(item_after["version"].as_i64().unwrap(), item_ver_before + 1);
    let (st, hist) = env
        .get(&lead, &format!("/v1/work-items/{item_id}/history"))
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        hist["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|h| h["version"].as_i64() == Some(item_ver_before + 1)),
        "clearing team_id records a history row matching the bumped version"
    );

    // Finished requests and steps kept intact with cleared team references.
    let (st, finished_work_req) = env
        .get(&env.owner, &format!("/v1/requests/{open_req_id}"))
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(finished_work_req["destinationTeamId"], Value::Null);
    let (st, finished_svc_req) = env
        .get(&env.owner, &format!("/v1/requests/{svc_req_id}"))
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(finished_svc_req["steps"][0]["teamId"], Value::Null);
    env.finish().await;
}

#[tokio::test]
async fn r2_p1_team_detached_hides_triage_and_finished_requests_from_other_team_leads() {
    let env = Env::new().await;
    let lead_a = env.invite("lead-a@acme.test", OrgRole::Member).await;
    let lead_b = env.invite("lead-b@acme.test", OrgRole::Member).await;
    let assignee = env.invite("assignee@acme.test", OrgRole::Member).await;

    let (st, team_a) = env
        .post(
            &env.owner,
            "/v1/teams",
            json!({
                "name": "Team A",
                "handle": "team-a",
                "description": "",
                "leadId": lead_a.id,
                "autoSpace": false
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let team_a_id = team_a["id"].as_str().unwrap();

    let (st, team_b) = env
        .post(
            &env.owner,
            "/v1/teams",
            json!({
                "name": "Team B",
                "handle": "team-b",
                "description": "",
                "leadId": lead_b.id,
                "autoSpace": false
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let team_b_id = team_b["id"].as_str().unwrap();

    // Standalone triage work item owned by team_a, assigned to assignee.
    let (st, item) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Team A triage item",
                "typeKey": "task",
                "projectId": null,
                "teamId": team_a_id,
                "parentId": null,
                "assigneeId": assignee.id,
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
    let item_id = item["id"].as_str().unwrap();
    let (st, transitioned) = env
        .post(
            &env.owner,
            &format!("/v1/work-items/{item_id}/transition"),
            json!({ "category": "triage", "expectedVersion": 1 }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let ver_before_delete = transitioned["version"].as_i64().unwrap();

    // Standalone work request routed to team_a, then declined so team_a can be deleted.
    let (st, req) = env
        .post(
            &assignee,
            "/v1/work-requests",
            json!({
                "title": "Team A private intake",
                "description": "",
                "projectId": null,
                "destinationTeamId": team_a_id,
                "priority": "medium"
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let req_id = req["id"].as_str().unwrap();
    assert_eq!(
        env.post(
            &lead_a,
            &format!("/v1/work-requests/{req_id}/decide"),
            json!({ "expectedVersion": 1, "decision": "decline", "reason": "Closed" }),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Before delete: unrelated lead_b cannot see either row.
    assert_eq!(
        env.get(&lead_b, &format!("/v1/work-items/{item_id}"))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        env.get(&lead_b, &format!("/v1/requests/{req_id}")).await.0,
        StatusCode::NOT_FOUND
    );

    // Delete team_a: both rows have their team cleared and team_detached set to true.
    assert_eq!(
        env.delete(&env.owner, &format!("/v1/teams/{team_a_id}"))
            .await
            .0,
        StatusCode::NO_CONTENT
    );

    // After delete: unrelated lead_b STILL cannot see either detached row via direct GET,
    // list, or isUnassignedToTeam filter.
    assert_eq!(
        env.get(&lead_b, &format!("/v1/work-items/{item_id}"))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    let (st, list_items) = env
        .get(&lead_b, "/v1/work-items?isUnassignedToTeam=true")
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !list_items["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"].as_str() == Some(item_id)),
        "unrelated team lead must not see detached triage item in unassigned list"
    );
    assert_eq!(
        env.get(&lead_b, &format!("/v1/requests/{req_id}")).await.0,
        StatusCode::NOT_FOUND
    );
    let (st, list_reqs) = env.get(&lead_b, "/v1/requests").await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !list_reqs["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"].as_str() == Some(req_id)),
        "unrelated team lead must not see detached finished request in list"
    );

    // Assignee/reporter and org admin still retain access.
    assert_eq!(
        env.get(&assignee, &format!("/v1/work-items/{item_id}"))
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        env.get(&assignee, &format!("/v1/requests/{req_id}"))
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        env.get(&env.owner, &format!("/v1/work-items/{item_id}"))
            .await
            .0,
        StatusCode::OK
    );

    // Reassigning the item to team_b clears team_detached, so lead_b can see it,
    // and subsequently clearing teamId back to null makes it normal unassigned triage.
    let (st, reassigned) = env
        .patch(
            &env.owner,
            &format!("/v1/work-items/{item_id}"),
            json!({
                "expectedVersion": ver_before_delete + 1,
                "changes": { "teamId": team_b_id }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        env.get(&lead_b, &format!("/v1/work-items/{item_id}"))
            .await
            .0,
        StatusCode::OK
    );
    let ver_reassigned = reassigned["version"].as_i64().unwrap();
    assert_eq!(
        env.patch(
            &env.owner,
            &format!("/v1/work-items/{item_id}"),
            json!({
                "expectedVersion": ver_reassigned,
                "changes": { "teamId": null }
            }),
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        env.get(&lead_b, &format!("/v1/work-items/{item_id}"))
            .await
            .0,
        StatusCode::OK
    );
    env.finish().await;
}

#[tokio::test]
async fn r2_p3_approved_step_on_open_request_blocks_team_delete_and_orphaned_step_requires_admin() {
    let env = Env::new().await;
    let lead_a = env.invite("lead-a-p3@acme.test", OrgRole::Member).await;
    let lead_b = env.invite("lead-b-p3@acme.test", OrgRole::Member).await;
    let approver_2 = env.invite("approver2@acme.test", OrgRole::Member).await;
    let reporter = env.invite("reporter-p3@acme.test", OrgRole::Member).await;

    let (st, team_a) = env
        .post(
            &env.owner,
            "/v1/teams",
            json!({
                "name": "Approval Team A",
                "handle": "approval-a",
                "description": "",
                "leadId": lead_a.id,
                "autoSpace": false
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let team_a_id = team_a["id"].as_str().unwrap();

    let (st, _team_b) = env
        .post(
            &env.owner,
            "/v1/teams",
            json!({
                "name": "Other Team B",
                "handle": "other-b",
                "description": "",
                "leadId": lead_b.id,
                "autoSpace": false
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);

    // Multi-step request: step 1 belongs to team_a, step 2 belongs to approver_2.
    let (st, req) = env
        .post(
            &reporter,
            "/v1/requests",
            json!({
                "serviceId": "system_access",
                "title": "Two-step approval",
                "description": "",
                "projectId": null,
                "destinationTeamId": null,
                "priority": "medium",
                "answers": {},
                "approvers": [
                    { "name": "Team A Review", "approverId": null, "teamId": team_a_id },
                    { "name": "Security Review", "approverId": approver_2.id, "teamId": null }
                ]
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let req_id = req["id"].as_str().unwrap();
    let step1_id = req["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["teamId"].as_str() == Some(team_a_id))
        .unwrap()["id"]
        .as_str()
        .unwrap();

    // lead_a approves step 1; request remains pending waiting on step 2.
    assert_eq!(
        env.post(
            &lead_a,
            &format!("/v1/requests/{req_id}/decisions"),
            json!({
                "stepId": step1_id,
                "expectedVersion": 1,
                "decision": "approve",
                "reason": "Team A ok"
            }),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Even though step 1 is already approved, the request is still open so deleting team_a MUST fail with 409.
    let (st, body) = env
        .delete(&env.owner, &format!("/v1/teams/{team_a_id}"))
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "team_has_open_requests");

    // A step without an approver and without a team cannot be decided by an unrelated team lead (403),
    // only by an org admin (200).
    let (st, unowned_req) = env
        .post(
            &reporter,
            "/v1/requests",
            json!({
                "serviceId": "time_off",
                "title": "Unassigned step request",
                "description": "",
                "projectId": null,
                "destinationTeamId": null,
                "priority": "medium",
                "answers": {}
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let unowned_req_id = unowned_req["id"].as_str().unwrap();
    let unowned_step_id = unowned_req["steps"][0]["id"].as_str().unwrap();
    assert_eq!(unowned_req["steps"][0]["approverId"], Value::Null);
    assert_eq!(unowned_req["steps"][0]["teamId"], Value::Null);

    let (st, body) = env
        .post(
            &lead_b,
            &format!("/v1/requests/{unowned_req_id}/decisions"),
            json!({
                "stepId": unowned_step_id,
                "expectedVersion": 1,
                "decision": "approve",
                "reason": "Unauthorized lead"
            }),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(error_code(&body), "permission_denied");

    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/requests/{unowned_req_id}/decisions"),
            json!({
                "stepId": unowned_step_id,
                "expectedVersion": 1,
                "decision": "approve",
                "reason": "Org admin approved"
            }),
        )
        .await
        .0,
        StatusCode::OK
    );
    env.finish().await;
}

#[tokio::test]
async fn r2_p6_concurrent_team_delete_and_bulk_edit_never_deadlocks() {
    let env = Env::new().await;
    let lead = env.invite("conc-lead@acme.test", OrgRole::Member).await;

    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "CON",
                "name": "Concurrency",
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
    let proj_id = proj["id"].as_str().unwrap().to_owned();

    // Create 12 iterations of (team + 4 items already on the team + 4 items being assigned to it)
    // and race DELETE /v1/teams/{id} against POST /v1/work-items/bulk-edit setting teamId.
    for round in 0..12 {
        let (st, team) = env
            .post(
                &env.owner,
                "/v1/teams",
                json!({
                    "name": format!("Race Team {round}"),
                    "handle": format!("race-{round}"),
                    "description": "",
                    "leadId": lead.id,
                    "autoSpace": false
                }),
            )
            .await;
        assert_eq!(st, StatusCode::CREATED);
        let team_id = team["id"].as_str().unwrap().to_owned();

        let mut targets = Vec::new();
        for idx in 0..4 {
            let initial_team = if idx % 2 == 0 {
                Value::String(team_id.clone())
            } else {
                Value::Null
            };
            let (st, item) = env
                .post(
                    &env.owner,
                    "/v1/work-items",
                    json!({
                        "title": format!("Race item {round}-{idx}"),
                        "typeKey": "task",
                        "projectId": proj_id,
                        "teamId": initial_team,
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
            targets.push(json!({
                "id": item["id"].as_str().unwrap(),
                "expectedVersion": 1
            }));
        }

        let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let b1 = std::sync::Arc::clone(&barrier);
        let b2 = std::sync::Arc::clone(&barrier);
        let del_uri = format!("/v1/teams/{team_id}");
        let bulk_body = json!({
            "targets": targets,
            "changes": { "teamId": team_id }
        });

        let (del_res, bulk_res) = tokio::join!(
            async {
                b1.wait().await;
                env.delete(&env.owner, &del_uri).await
            },
            async {
                b2.wait().await;
                env.post(&env.owner, "/v1/work-items/bulk-edit", bulk_body)
                    .await
            }
        );

        assert_eq!(
            del_res.0,
            StatusCode::NO_CONTENT,
            "round {round} team delete failed: {:?}",
            del_res
        );
        assert!(
            matches!(
                bulk_res.0,
                StatusCode::OK | StatusCode::NOT_FOUND | StatusCode::CONFLICT
            ),
            "round {round} bulk edit returned unexpected status {:?}: {:?}",
            bulk_res.0,
            bulk_res.1
        );
        assert_ne!(
            bulk_res.0,
            StatusCode::INTERNAL_SERVER_ERROR,
            "round {round} deadlocked / returned 500: {:?}",
            bulk_res.1
        );
    }

    env.finish().await;
}
