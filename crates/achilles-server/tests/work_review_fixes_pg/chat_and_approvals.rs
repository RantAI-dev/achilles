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

#[tokio::test]
async fn r2_p4_include_parts_filters_hidden_and_deleted_chat_messages_before_paging() {
    let env = Env::new().await;
    let late = env.invite("late-member@acme.test", OrgRole::Member).await;

    let (st, conv) = env
        .post(
            &env.owner,
            "/v1/conversations",
            json!({ "kind": "channel", "name": "History Cut Room", "memberIds": [] }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let conv_id = conv["id"].as_str().unwrap();

    // Hide prior history from new members.
    assert_eq!(
        env.patch(
            &env.owner,
            &format!("/v1/conversations/{conv_id}/settings"),
            json!({ "historyVisibleToNewMembers": false }),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Send m1 BEFORE late joins.
    let (st, m1) = env
        .post(
            &env.owner,
            &format!("/v1/conversations/{conv_id}/messages"),
            json!({ "body": "Before late joined" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let m1_id = m1["id"].as_str().unwrap();

    // Add late member now -> their hidden_through_seq = m1.seq.
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/conversations/{conv_id}/members"),
            json!({ "userIds": [late.id] }),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Send a thread reply to m1 (seq > cut, but thread_seq == m1.seq <= cut -> still hidden!).
    let (st, m1_reply) = env
        .post(
            &env.owner,
            &format!("/v1/conversations/{conv_id}/messages"),
            json!({ "body": "Reply to hidden root", "threadRootId": m1_id }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let m1_reply_id = m1_reply["id"].as_str().unwrap();

    // Send m2, m_del, and m3 AFTER late joined.
    let (st, m2) = env
        .post(
            &env.owner,
            &format!("/v1/conversations/{conv_id}/messages"),
            json!({ "body": "Visible message 2" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let m2_id = m2["id"].as_str().unwrap();

    let (st, m_del) = env
        .post(
            &env.owner,
            &format!("/v1/conversations/{conv_id}/messages"),
            json!({ "body": "Will be deleted" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let m_del_id = m_del["id"].as_str().unwrap();

    let (st, m3) = env
        .post(
            &env.owner,
            &format!("/v1/conversations/{conv_id}/messages"),
            json!({ "body": "Visible message 3" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let m3_id = m3["id"].as_str().unwrap();

    // Company project so late can read every work item.
    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "VIS",
                "name": "Visible Project",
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

    // Link a readable work item to each message (m1, m1_reply, m2, m_del, m3).
    let mut item_by_msg = std::collections::HashMap::new();
    for (label, msg_id) in [
        ("Item m1", m1_id),
        ("Item m1_reply", m1_reply_id),
        ("Item m2", m2_id),
        ("Item m_del", m_del_id),
        ("Item m3", m3_id),
    ] {
        let (st, item) = env
            .post(
                &env.owner,
                "/v1/work-items",
                json!({
                    "title": label,
                    "typeKey": "task",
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
        let item_id = item["id"].as_str().unwrap().to_owned();
        assert_eq!(
            env.post(
                &env.owner,
                &format!("/v1/work-items/{item_id}/resource-links"),
                json!({
                    "expectedVersion": 1,
                    "source": {
                        "sourceModule": "chat",
                        "resourceType": "channel",
                        "resourceId": conv_id,
                        "partType": "message",
                        "partId": msg_id
                    }
                }),
            )
            .await
            .0,
            StatusCode::CREATED
        );
        item_by_msg.insert(msg_id.to_owned(), item_id);
    }

    // Remove m_del from messages table to simulate a deleted message.
    sqlx::query("DELETE FROM messages WHERE id = $1")
        .bind(uuid::Uuid::parse_str(m_del_id).unwrap())
        .execute(&env.pool)
        .await
        .unwrap();

    // Late member queries with includeParts=true&limit=2: MUST get a full page of [m2, m3]
    // with nextCursor=null (m1, m1_reply, and m_del all filtered BEFORE paging).
    let (st, page) = env
        .get(
            &late,
            &format!(
                "/v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId={conv_id}&includeParts=true&limit=2"
            ),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let rows = page["data"].as_array().unwrap();
    assert_eq!(rows.len(), 2, "page must stay full with only visible messages");
    assert_eq!(page["nextCursor"], Value::Null);
    let mut part_ids: Vec<&str> = rows
        .iter()
        .map(|r| r["partId"].as_str().unwrap())
        .collect();
    part_ids.sort_unstable();
    let mut expected = vec![m2_id, m3_id];
    expected.sort_unstable();
    assert_eq!(part_ids, expected);

    // Owner sees m1, m1_reply, m2, m3 — still excluding deleted m_del.
    let (st, owner_page) = env
        .get(
            &env.owner,
            &format!(
                "/v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId={conv_id}&includeParts=true&limit=10"
            ),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let mut owner_parts: Vec<&str> = owner_page["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["partId"].as_str().unwrap())
        .collect();
    owner_parts.sort_unstable();
    let mut expected_owner = vec![m1_id, m1_reply_id, m2_id, m3_id];
    expected_owner.sort_unstable();
    assert_eq!(owner_parts, expected_owner);
    env.finish().await;
}

