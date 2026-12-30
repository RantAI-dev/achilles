use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PgTupleWriter, Relation, Subject, SubjectType, Tuple,
    TupleSubject,
};
use axum::http::StatusCode;
use serde_json::json;
use uuid::Uuid;

use super::common::{Env, error_code};

async fn seed_ready_blob(
    env: &Env,
    org_id: Uuid,
    owner_user_id: Uuid,
    status: &str,
    grant_viewer_to: &[Uuid],
) -> Uuid {
    let blob_id = Uuid::now_v7();
    let mut tx = env.pool.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO blobs (id, org_id, sha256, size, content_type, filename, uploaded_by, status, storage_key, expires_at, uploaded_at)
         VALUES ($1, $2, $3, 12, 'text/plain', 'note.txt', $4, $5, $6, now() + interval '1 hour', CASE WHEN $5 = 'ready' THEN now() END)",
    )
    .bind(blob_id)
    .bind(org_id)
    .bind(&[1u8; 32][..])
    .bind(owner_user_id)
    .bind(status)
    .bind((status == "ready").then(|| format!("blobs/{org_id}/{blob_id}/1")))
    .execute(&mut *tx)
    .await
    .unwrap();

    let org = OrgId::new(org_id).unwrap();
    let obj = ObjectRef::new(ObjectType::new("blob").unwrap(), blob_id).unwrap();
    let owner_rel = Relation::new("owner").unwrap();
    let viewer_rel = Relation::new("viewer").unwrap();
    let user_kind = SubjectType::User;
    let owner_subj = Subject::new(user_kind, owner_user_id).unwrap();
    let mut tuples = vec![
        Tuple {
            object: obj.clone(),
            relation: owner_rel,
            subject: TupleSubject::Subject(owner_subj),
        },
        Tuple {
            object: obj.clone(),
            relation: viewer_rel.clone(),
            subject: TupleSubject::Subject(owner_subj),
        },
    ];
    for &viewer_id in grant_viewer_to {
        tuples.push(Tuple {
            object: obj.clone(),
            relation: viewer_rel.clone(),
            subject: TupleSubject::Subject(Subject::new(user_kind, viewer_id).unwrap()),
        });
    }
    let ctx = AuditContext {
        actor: Actor::system(),
        request_id: None,
    };
    PgTupleWriter::write(&mut tx, org, &ctx, &tuples)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    blob_id
}

#[tokio::test]
async fn work_comment_attachments_require_blob_access_and_ready_status() {
    let env = Env::new().await;
    let member = env.invite("member@acme.test", OrgRole::Member).await;
    let (other_org_id, other_owner) = env
        .create_other_org_owner("Other Org", "owner@other.test")
        .await;

    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "CMT",
                "name": "Comments",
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

    let (st, item) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Comment target",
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

    let own_blob = seed_ready_blob(&env, env.org_id, member.id, "ready", &[]).await;
    let shared_blob = seed_ready_blob(&env, env.org_id, env.owner.id, "ready", &[member.id]).await;
    let other_user_blob = seed_ready_blob(&env, env.org_id, env.owner.id, "ready", &[]).await;
    let foreign_org_blob = seed_ready_blob(&env, other_org_id, other_owner.id, "ready", &[]).await;
    let pending_blob = seed_ready_blob(&env, env.org_id, member.id, "pending", &[]).await;
    let missing_blob = Uuid::now_v7();

    // Own ready blob and shared ready blob are accepted.
    let (st, created) = env
        .post(
            &member,
            &format!("/v1/work-items/{item_id}/comments"),
            json!({
                "body": "Attached files",
                "attachmentIds": [own_blob.to_string(), shared_blob.to_string()],
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(created["attachmentIds"].as_array().unwrap().len(), 2);

    // Another user's blob, a foreign-org blob, a pending blob, and a missing id all return 404 not_found.
    for denied_blob in [
        other_user_blob,
        foreign_org_blob,
        pending_blob,
        missing_blob,
    ] {
        let (st, body) = env
            .post(
                &member,
                &format!("/v1/work-items/{item_id}/comments"),
                json!({
                    "body": "Should fail",
                    "attachmentIds": [denied_blob.to_string()],
                }),
            )
            .await;
        assert_eq!(st, StatusCode::NOT_FOUND, "blob={denied_blob}");
        assert_eq!(error_code(&body), "not_found");
    }

    env.finish().await;
}
