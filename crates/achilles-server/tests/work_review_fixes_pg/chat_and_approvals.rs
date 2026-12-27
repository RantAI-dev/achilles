use super::common::{Env, error_code};
use achilles_core::OrgRole;
use axum::http::StatusCode;
use serde_json::{Value, json};

#[tokio::test]
async fn item5_reverse_lookup_include_parts_paginates_and_enforces_acl() {
    let env = Env::new().await;
    let member = env.invite("member@acme.test", OrgRole::Member).await;

    let (st, room) = env
        .post(
            &env.owner,
            "/v1/conversations",
            json!({ "kind": "channel", "name": "work-room", "memberIds": [member.id] }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let room_id = room["id"].as_str().unwrap();
    let (_, m1) = env
        .post(
            &env.owner,
            &format!("/v1/conversations/{room_id}/messages"),
            json!({ "body": "m1" }),
        )
        .await;
    let (_, m2) = env
        .post(
            &env.owner,
            &format!("/v1/conversations/{room_id}/messages"),
            json!({ "body": "m2" }),
        )
        .await;
    let m1_id = m1["id"].as_str().unwrap();
    let m2_id = m2["id"].as_str().unwrap();

    let (_, pub_proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "PUB",
                "name": "Public",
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
    let (_, priv_proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "PRV",
                "name": "Private",
                "description": "",
                "color": "#000000",
                "visibility": "private",
                "leadId": env.owner.id,
                "ownerTeamId": null,
                "memberIds": [],
                "targetOn": null
            }),
        )
        .await;

    let item_body = |title: &str, pid: &Value| {
        json!({
            "title": title,
            "typeKey": "task",
            "projectId": pid,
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
        })
    };
    let (_, item_a) = env
        .post(
            &env.owner,
            "/v1/work-items",
            item_body("A", &pub_proj["id"]),
        )
        .await;
    let (_, item_b) = env
        .post(
            &env.owner,
            "/v1/work-items",
            item_body("B", &pub_proj["id"]),
        )
        .await;
    let (_, hidden) = env
        .post(
            &env.owner,
            "/v1/work-items",
            item_body("Hidden", &priv_proj["id"]),
        )
        .await;
    let a_id = item_a["id"].as_str().unwrap();
    let b_id = item_b["id"].as_str().unwrap();
    let h_id = hidden["id"].as_str().unwrap();

    let link_src = |mid: &str| {
        json!({
            "sourceModule": "chat",
            "resourceType": "channel",
            "resourceId": room_id,
            "partType": "message",
            "partId": mid,
            "revisionId": null
        })
    };
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{a_id}/resource-links"),
            json!({ "expectedVersion": 1, "source": link_src(m1_id) }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{a_id}/resource-links"),
            json!({ "expectedVersion": 2, "source": link_src(m2_id) }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{b_id}/resource-links"),
            json!({ "expectedVersion": 1, "source": link_src(m1_id) }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-items/{h_id}/resource-links"),
            json!({ "expectedVersion": 1, "source": link_src(m2_id) }),
        )
        .await
        .0,
        StatusCode::CREATED
    );

    // Existing whole-resource caller keeps per-item deduplication.
    let (st, legacy) = env
        .get(
            &member,
            &format!("/v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId={room_id}"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let mut legacy_ids: Vec<&str> = legacy["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["itemId"].as_str().unwrap())
        .collect();
    legacy_ids.sort_unstable();
    let mut expected_legacy = vec![a_id, b_id];
    expected_legacy.sort_unstable();
    assert_eq!(legacy_ids, expected_legacy);

    // includeParts=true&limit=2 returns all 3 readable (part, item) pairs across 2 pages.
    let (st, p1) = env
        .get(
            &member,
            &format!("/v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId={room_id}&includeParts=true&limit=2"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(p1["data"].as_array().unwrap().len(), 2);
    let cursor = p1["nextCursor"].as_str().unwrap();
    let (st, p2) = env
        .get(
            &member,
            &format!("/v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId={room_id}&includeParts=true&limit=2&cursor={cursor}"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(p2["data"].as_array().unwrap().len(), 1);
    assert_eq!(p2["nextCursor"], Value::Null);

    let mut pairs: Vec<String> = p1["data"]
        .as_array()
        .unwrap()
        .iter()
        .chain(p2["data"].as_array().unwrap().iter())
        .map(|r| {
            format!(
                "{}:{}:{}",
                r["partType"].as_str().unwrap(),
                r["partId"].as_str().unwrap(),
                r["itemId"].as_str().unwrap()
            )
        })
        .collect();
    pairs.sort();
    let mut expected = vec![
        format!("message:{m1_id}:{a_id}"),
        format!("message:{m2_id}:{a_id}"),
        format!("message:{m1_id}:{b_id}"),
    ];
    expected.sort();
    assert_eq!(pairs, expected);
    env.finish().await;
}

#[tokio::test]
async fn item6_approval_sync_formats_decided_at_rfc3339() {
    let env = Env::new().await;
    let approver = env.invite("approver@acme.test", OrgRole::Member).await;

    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "APR",
                "name": "Approvals",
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

    let (st, item) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Launch gate",
                "typeKey": "task",
                "projectId": proj["id"],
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
    let item_id = item["id"].as_str().unwrap();

    let (st, link) = env
        .post(
            &env.owner,
            &format!("/v1/work-items/{item_id}/approval-requests"),
            json!({
                "expectedVersion": 1,
                "approverId": approver.id,
                "title": "Security review",
                "description": "Check scopes",
                "stepName": "Security"
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let req_id = link["requestId"].as_str().unwrap();
    let step_id = link["stepId"].as_str().unwrap();

    let (st, _) = env
        .post(
            &approver,
            &format!("/v1/requests/{req_id}/decisions"),
            json!({
                "stepId": step_id,
                "expectedVersion": 1,
                "decision": "approve",
                "reason": "Looks good"
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    let (st, approvals) = env
        .get(
            &env.owner,
            &format!("/v1/work-items/{item_id}/approval-requests"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let decided_at = approvals["data"][0]["decidedAt"].as_str().unwrap();
    assert!(!decided_at.contains("TS_FMT"));
    // Exact RFC 3339 UTC with 3 decimals: YYYY-MM-DDTHH:MM:SS.sssZ
    assert_eq!(decided_at.len(), 24, "unexpected decidedAt: {decided_at}");
    assert!(
        decided_at.ends_with('Z'),
        "decidedAt must be UTC: {decided_at}"
    );
    assert_eq!(&decided_at[4..5], "-");
    assert_eq!(&decided_at[10..11], "T");
    assert_eq!(&decided_at[19..20], ".");
    env.finish().await;
}

