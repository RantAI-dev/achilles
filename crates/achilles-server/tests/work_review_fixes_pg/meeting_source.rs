use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_meetings::{
    Caller as MeetingCaller, CreateMeetingInput, MeetingService, livekit::NoopMediaPlane,
};
use axum::http::StatusCode;
use serde_json::json;
use uuid::Uuid;

use super::common::{Env, error_code};

fn meeting_caller(org_id: Uuid, user_id: Uuid, role: OrgRole) -> MeetingCaller {
    MeetingCaller {
        user_id,
        org_id,
        role,
        request_id: None,
    }
}

#[tokio::test]
async fn meeting_source_respects_participant_admission_state() {
    let env = Env::new_with_conference(true).await;
    let denied_user = env.invite("denied@acme.test", OrgRole::Member).await;
    let removed_user = env.invite("removed@acme.test", OrgRole::Member).await;
    let pending_user = env.invite("pending@acme.test", OrgRole::Member).await;

    let meetings = MeetingService::new(
        env.pool.clone(),
        Arc::clone(&env.perm),
        Some(Arc::new(NoopMediaPlane::new(None))),
        "",
    );
    let host_caller = meeting_caller(env.org_id, env.owner.id, OrgRole::Owner);
    let created = meetings
        .create_meeting(
            &host_caller,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Quarterly planning".to_owned(),
                participant_ids: vec![
                    denied_user.id.to_string(),
                    removed_user.id.to_string(),
                    pending_user.id.to_string(),
                ],
                is_lobby_enabled: true,
            },
        )
        .await
        .unwrap();
    let meeting_id = created.meeting.id;

    let meeting_source = json!({
        "sourceModule": "meetings",
        "resourceType": "meeting",
        "resourceId": meeting_id.to_string(),
    });

    // Create a company project so all three members can read the work items.
    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "MTG",
                "name": "Meetings",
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

    // Item 1 carries the meeting as its origin (captured by the host).
    let (st, captured) = env
        .post(
            &env.owner,
            "/v1/work-captures",
            json!({
                "captureId": Uuid::now_v7(),
                "source": meeting_source,
                "targetKind": "work_item",
                "draft": {
                    "title": "Follow up",
                    "typeKey": "task",
                    "projectId": proj_id,
                    "priority": "medium"
                }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let origin_item_id = captured["targetId"].as_str().unwrap();

    // Item 2 carries the meeting as a reference link.
    let (st, ref_item) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Reference item",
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
    let ref_item_id = ref_item["id"].as_str().unwrap();

    // A pending participant still resolves the meeting title and can attach a reference link.
    let (st, linked) = env
        .post(
            &pending_user,
            &format!("/v1/work-items/{ref_item_id}/resource-links"),
            json!({
                "expectedVersion": 1,
                "source": meeting_source,
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(linked["title"], json!("Quarterly planning"));

    // Deny one participant and kick another; both participant rows are set to `rejected`.
    meetings
        .deny_participant(&host_caller, meeting_id, denied_user.id)
        .await
        .unwrap();
    meetings
        .kick_participant(&host_caller, meeting_id, removed_user.id)
        .await
        .unwrap();

    // Create a fresh item each rejected caller tries to link the meeting to.
    let (st, extra_item) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Extra item",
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
    let extra_item_id = extra_item["id"].as_str().unwrap();

    for user in [&denied_user, &removed_user] {
        // Origin link hides title and source metadata.
        let (st, body) = env
            .get(
                user,
                &format!("/v1/work-items/{origin_item_id}/resource-links"),
            )
            .await;
        assert_eq!(st, StatusCode::OK);
        let rows = body["data"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["restricted"], json!(true));
        assert!(rows[0]["title"].is_null());
        assert!(rows[0]["source"].is_null());

        // Reference link is omitted from the list.
        let (st, body) = env
            .get(
                user,
                &format!("/v1/work-items/{ref_item_id}/resource-links"),
            )
            .await;
        assert_eq!(st, StatusCode::OK);
        assert!(body["data"].as_array().unwrap().is_empty());

        // Attempting to attach the meeting returns 404 not_found.
        let (st, body) = env
            .post(
                user,
                &format!("/v1/work-items/{extra_item_id}/resource-links"),
                json!({
                    "expectedVersion": 1,
                    "source": meeting_source,
                }),
            )
            .await;
        assert_eq!(st, StatusCode::NOT_FOUND);
        assert_eq!(error_code(&body), "not_found");
    }

    // Pending participant still sees both the origin title and the reference link.
    let (st, body) = env
        .get(
            &pending_user,
            &format!("/v1/work-items/{origin_item_id}/resource-links"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let rows = body["data"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["restricted"], json!(false));
    assert_eq!(rows[0]["title"], json!("Quarterly planning"));

    // Resetting the participant row for a new session makes the meeting resolve again.
    sqlx::query(
        "UPDATE meeting_participants
         SET admission_state = 'pending', updated_at = now()
         WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3",
    )
    .bind(meeting_id)
    .bind(env.org_id)
    .bind(denied_user.id)
    .execute(&env.pool)
    .await
    .unwrap();

    let (st, body) = env
        .get(
            &denied_user,
            &format!("/v1/work-items/{origin_item_id}/resource-links"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let rows = body["data"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["restricted"], json!(false));
    assert_eq!(rows[0]["title"], json!("Quarterly planning"));

    let (st, body) = env
        .get(
            &denied_user,
            &format!("/v1/work-items/{ref_item_id}/resource-links"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["data"].as_array().unwrap().len(), 1);

    // Waiting participants also continue to resolve.
    sqlx::query(
        "UPDATE meeting_participants
         SET admission_state = 'waiting', updated_at = now()
         WHERE meeting_id = $1 AND participant_org_id = $2 AND user_id = $3",
    )
    .bind(meeting_id)
    .bind(env.org_id)
    .bind(removed_user.id)
    .execute(&env.pool)
    .await
    .unwrap();
    let (st, body) = env
        .get(
            &removed_user,
            &format!("/v1/work-items/{origin_item_id}/resource-links"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let rows = body["data"].as_array().unwrap();
    assert_eq!(rows[0]["restricted"], json!(false));
    assert_eq!(rows[0]["title"], json!("Quarterly planning"));

    // A caller granted the meeting permission directly without a participant row still resolves.
    let direct_perm_user = env.invite("direct@acme.test", OrgRole::Member).await;
    let mut tx = env.pool.begin().await.unwrap();
    let org = achilles_perm::OrgId::new(env.org_id).unwrap();
    let tuple = achilles_perm::Tuple {
        object: achilles_perm::ObjectRef::new(
            achilles_perm::ObjectType::new("meeting").unwrap(),
            meeting_id,
        )
        .unwrap(),
        relation: achilles_perm::Relation::new("participant").unwrap(),
        subject: achilles_perm::TupleSubject::Subject(
            achilles_perm::Subject::new(achilles_perm::SubjectType::User, direct_perm_user.id)
                .unwrap(),
        ),
    };
    let ctx = achilles_audit::AuditContext {
        actor: achilles_audit::Actor::system(),
        request_id: None,
    };
    achilles_perm::PgTupleWriter::write(&mut tx, org, &ctx, &[tuple])
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let (st, body) = env
        .get(
            &direct_perm_user,
            &format!("/v1/work-items/{origin_item_id}/resource-links"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let rows = body["data"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["restricted"], json!(false));
    assert_eq!(rows[0]["title"], json!("Quarterly planning"));

    let (st, body) = env
        .get(
            &direct_perm_user,
            &format!("/v1/work-items/{ref_item_id}/resource-links"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["data"].as_array().unwrap().len(), 1);

    let (st, linked) = env
        .post(
            &direct_perm_user,
            &format!("/v1/work-items/{extra_item_id}/resource-links"),
            json!({
                "expectedVersion": 1,
                "source": meeting_source,
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(linked["title"], json!("Quarterly planning"));

    env.finish().await;
}
