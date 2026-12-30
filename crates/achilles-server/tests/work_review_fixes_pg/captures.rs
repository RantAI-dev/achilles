use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_meetings::{
    Caller as MeetingCaller, CreateMeetingInput, MeetingService, livekit::NoopMediaPlane,
};
use axum::http::StatusCode;
use serde_json::json;
use uuid::Uuid;

use super::common::{Env, error_code};

async fn create_test_meeting(env: &Env, participant_ids: Vec<String>) -> Uuid {
    let meetings = MeetingService::new(
        env.pool.clone(),
        Arc::clone(&env.perm),
        Some(Arc::new(NoopMediaPlane::new(None))),
        "",
    );
    let host = MeetingCaller {
        user_id: env.owner.id,
        org_id: env.org_id,
        role: OrgRole::Owner,
        request_id: None,
    };
    meetings
        .create_meeting(
            &host,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Action sync".to_owned(),
                participant_ids,
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap()
        .meeting
        .id
}

#[tokio::test]
async fn capture_hidden_and_missing_projects_both_return_404() {
    let env = Env::new_with_conference(true).await;
    let member = env.invite("member@acme.test", OrgRole::Member).await;
    let meeting_id = create_test_meeting(&env, vec![member.id.to_string()]).await;

    // Private project owned by owner; member is not listed.
    let (st, private_proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "PRV",
                "name": "Private",
                "description": "",
                "color": "#2563eb",
                "visibility": "private",
                "leadId": env.owner.id,
                "ownerTeamId": null,
                "memberIds": [],
                "targetOn": null
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let private_id = private_proj["id"].as_str().unwrap().to_owned();
    let missing_id = Uuid::now_v7().to_string();

    for project_id in [private_id, missing_id] {
        let (st, body) = env
            .post(
                &member,
                "/v1/work-captures",
                json!({
                    "captureId": Uuid::now_v7(),
                    "source": {
                        "sourceModule": "meetings",
                        "resourceType": "meeting",
                        "resourceId": meeting_id.to_string(),
                        "partType": "action_item",
                        "partId": Uuid::now_v7().to_string()
                    },
                    "targetKind": "work_item",
                    "draft": {
                        "title": "Hidden project test",
                        "typeKey": "task",
                        "projectId": project_id,
                        "priority": "medium"
                    }
                }),
            )
            .await;
        assert_eq!(st, StatusCode::NOT_FOUND, "project_id={project_id}");
        assert_eq!(error_code(&body), "not_found");
    }

    env.finish().await;
}

#[tokio::test]
async fn capture_meeting_action_scopes_dedupe_to_readable_items() {
    let env = Env::new_with_conference(true).await;
    let p_private_peer = env.invite("peer@acme.test", OrgRole::Member).await;
    let p_outsider = env.invite("outsider@acme.test", OrgRole::Member).await;
    let meeting_id = create_test_meeting(
        &env,
        vec![p_private_peer.id.to_string(), p_outsider.id.to_string()],
    )
    .await;

    let (st, private_proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "SEC",
                "name": "Owner Private",
                "description": "",
                "color": "#2563eb",
                "visibility": "private",
                "leadId": env.owner.id,
                "ownerTeamId": null,
                "memberIds": [p_private_peer.id],
                "targetOn": null
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let private_proj_id = private_proj["id"].as_str().unwrap();

    let (st, outsider_proj) = env
        .post(
            &p_outsider,
            "/v1/projects",
            json!({
                "key": "OUT",
                "name": "Outsider Project",
                "description": "",
                "color": "#2563eb",
                "visibility": "private",
                "leadId": p_outsider.id,
                "ownerTeamId": null,
                "memberIds": [],
                "targetOn": null
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let outsider_proj_id = outsider_proj["id"].as_str().unwrap();

    let action_source = json!({
        "sourceModule": "meetings",
        "resourceType": "meeting",
        "resourceId": meeting_id.to_string(),
        "partType": "action_item",
        "partId": "action-1"
    });

    // Owner captures the meeting action into a private project.
    let (st, first) = env
        .post(
            &env.owner,
            "/v1/work-captures",
            json!({
                "captureId": Uuid::now_v7(),
                "source": action_source,
                "targetKind": "work_item",
                "draft": {
                    "title": "Action private",
                    "typeKey": "task",
                    "projectId": private_proj_id,
                    "priority": "medium"
                }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let first_id = first["targetId"].as_str().unwrap();

    // A participant who cannot read the private project creates their own item.
    let (st, second) = env
        .post(
            &p_outsider,
            "/v1/work-captures",
            json!({
                "captureId": Uuid::now_v7(),
                "source": action_source,
                "targetKind": "work_item",
                "draft": {
                    "title": "Action outsider",
                    "typeKey": "task",
                    "projectId": outsider_proj_id,
                    "priority": "medium"
                }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let second_id = second["targetId"].as_str().unwrap();
    assert_ne!(first_id, second_id);

    // A participant who can read the first item gets it back with 200 OK.
    let (st, replay_peer) = env
        .post(
            &p_private_peer,
            "/v1/work-captures",
            json!({
                "captureId": Uuid::now_v7(),
                "source": action_source,
                "targetKind": "work_item",
                "draft": {
                    "title": "Action peer",
                    "typeKey": "task",
                    "projectId": private_proj_id,
                    "priority": "medium"
                }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(replay_peer["targetId"], json!(first_id));

    env.finish().await;
}

#[tokio::test]
async fn capture_meeting_action_concurrent_requests_create_one_item() {
    let env = Env::new_with_conference(true).await;
    let peer = env.invite("peer@acme.test", OrgRole::Member).await;
    let meeting_id = create_test_meeting(&env, vec![peer.id.to_string()]).await;

    let (st, shared_proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "SHR",
                "name": "Shared",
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
    let shared_proj_id = shared_proj["id"].as_str().unwrap().to_owned();

    let action_id = Uuid::now_v7().to_string();
    let payload = |title: &str| {
        json!({
            "captureId": Uuid::now_v7(),
            "source": {
                "sourceModule": "meetings",
                "resourceType": "meeting",
                "resourceId": meeting_id.to_string(),
                "partType": "action_item",
                "partId": action_id
            },
            "targetKind": "work_item",
            "draft": {
                "title": title,
                "typeKey": "task",
                "projectId": shared_proj_id,
                "priority": "medium"
            }
        })
    };

    // Hold the organization write lock in a separate connection so both requests overlap on it.
    let lock_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .connect_with((*env.pool.connect_options()).clone())
        .await
        .unwrap();
    let mut lock_tx = lock_pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 7))")
        .bind(env.org_id.to_string())
        .execute(&mut *lock_tx)
        .await
        .unwrap();

    let org_key = env.org_id.to_string();
    let releaser = async {
        let mut waiting = 0i64;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(4);
        while tokio::time::Instant::now() < deadline {
            waiting = sqlx::query_scalar(
                "WITH k AS (SELECT hashtextextended($1, 7) AS v)
                 SELECT count(*)
                 FROM pg_locks, k
                 WHERE locktype = 'advisory'
                   AND objsubid = 1
                   AND NOT granted
                   AND classid = (((k.v >> 32) & 4294967295)::bigint)::oid
                   AND objid = ((k.v & 4294967295)::bigint)::oid",
            )
            .bind(&org_key)
            .fetch_one(&lock_pool)
            .await
            .unwrap();
            if waiting == 2 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        lock_tx.commit().await.unwrap();
        lock_pool.close().await;
        waiting
    };

    let ((st1, body1), (st2, body2), waiting) = tokio::join!(
        env.post(&env.owner, "/v1/work-captures", payload("First")),
        env.post(&peer, "/v1/work-captures", payload("Second")),
        releaser,
    );
    assert_eq!(
        waiting, 2,
        "expected both requests waiting on the organization lock"
    );

    let mut statuses = [st1, st2];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::CREATED]);
    assert_eq!(body1["targetId"], body2["targetId"]);

    let mut tx = env.pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
        .bind(env.org_id.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_captures
         WHERE org_id = $1 AND source_module = 'meetings' AND resource_type = 'meeting'
           AND resource_id = $2 AND part_type = 'action_item' AND part_id = $3",
    )
    .bind(env.org_id)
    .bind(meeting_id.to_string())
    .bind(&action_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(count, 1);

    env.finish().await;
}

#[tokio::test]
async fn capture_and_link_canonicalize_meeting_uuid_case() {
    let env = Env::new_with_conference(true).await;
    let meeting_id = create_test_meeting(&env, Vec::new()).await;
    let upper_id = meeting_id.to_string().to_uppercase();
    let lower_id = meeting_id.to_string().to_lowercase();

    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "CAS",
                "name": "Case",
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

    // Capturing the same action with uppercase and lowercase meeting and action ids produces one item.
    let action_id = Uuid::now_v7();
    let (st1, first) = env
        .post(
            &env.owner,
            "/v1/work-captures",
            json!({
                "captureId": Uuid::now_v7(),
                "source": {
                    "sourceModule": "meetings",
                    "resourceType": "meeting",
                    "resourceId": upper_id,
                    "partType": "action_item",
                    "partId": action_id.to_string().to_uppercase()
                },
                "targetKind": "work_item",
                "draft": {
                    "title": "Case capture",
                    "typeKey": "task",
                    "projectId": proj_id,
                    "priority": "medium"
                }
            }),
        )
        .await;
    assert_eq!(st1, StatusCode::CREATED);
    let first_id = first["targetId"].as_str().unwrap();

    let (st2, second) = env
        .post(
            &env.owner,
            "/v1/work-captures",
            json!({
                "captureId": Uuid::now_v7(),
                "source": {
                    "sourceModule": "meetings",
                    "resourceType": "meeting",
                    "resourceId": lower_id,
                    "partType": "action_item",
                    "partId": action_id.to_string().to_lowercase()
                },
                "targetKind": "work_item",
                "draft": {
                    "title": "Case capture repeat",
                    "typeKey": "task",
                    "projectId": proj_id,
                    "priority": "medium"
                }
            }),
        )
        .await;
    assert_eq!(st2, StatusCode::OK);
    assert_eq!(second["targetId"], json!(first_id));

    // Linking the same meeting in both cases produces one link.
    let (st, item) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Link target",
                "typeKey": "task",
                "projectId": proj_id,
                "teamId": null,
                "parentId": null,
                "assigneeId": env.owner.id,
                "priority": "medium",
                "startOn": null,
                "dueOn": null
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let item_id = item["id"].as_str().unwrap();

    let (l1_st, l1) = env
        .post(
            &env.owner,
            &format!("/v1/work-items/{item_id}/resource-links"),
            json!({
                "expectedVersion": 1,
                "source": {
                    "sourceModule": "meetings",
                    "resourceType": "meeting",
                    "resourceId": upper_id
                }
            }),
        )
        .await;
    assert_eq!(l1_st, StatusCode::CREATED);

    let (l2_st, l2) = env
        .post(
            &env.owner,
            &format!("/v1/work-items/{item_id}/resource-links"),
            json!({
                "expectedVersion": l1["itemVersion"],
                "source": {
                    "sourceModule": "meetings",
                    "resourceType": "meeting",
                    "resourceId": lower_id
                }
            }),
        )
        .await;
    assert_eq!(l2_st, StatusCode::OK);
    assert_eq!(l2["id"], l1["id"]);
    assert_eq!(l2["source"]["resourceId"], json!(lower_id));

    env.finish().await;
}
