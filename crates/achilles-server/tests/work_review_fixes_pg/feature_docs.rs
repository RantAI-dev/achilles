use achilles_auth::OrgRole;
use axum::http::StatusCode;
use serde_json::json;
use uuid::Uuid;

use super::common::{Env, error_code};

#[tokio::test]
async fn feature_documents_check_asset_access_live_title_replay_and_cascade() {
    let env = Env::new().await;
    let member = env.invite("member@acme.test", OrgRole::Member).await;
    let (_other_org, other_owner) = env
        .create_other_org_owner("Other Org", "owner@other.test")
        .await;

    // Create a company product and feature owned by env.owner.
    let (st, prod) = env
        .post(
            &env.owner,
            "/v1/products",
            json!({
                "name": "Core",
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

    let (st, feat) = env
        .post(
            &env.owner,
            &format!("/v1/products/{prod_id}/features"),
            json!({
                "name": "Search",
                "description": "",
                "areaId": null,
                "parentId": null,
                "ownerId": env.owner.id,
                "stage": "planned",
                "dependencyIds": []
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let feat_id = feat["id"].as_str().unwrap();

    // Workspace assets: readable (owner's private doc), another member's private doc,
    // other org's doc, and a trashed doc.
    let (st, readable) = env
        .post(
            &env.owner,
            "/v1/workspace/assets",
            json!({ "kind": "doc", "title": "Original spec" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let readable_id = readable["id"].as_str().unwrap();

    let (st, private_member_doc) = env
        .post(
            &member,
            "/v1/workspace/assets",
            json!({ "kind": "doc", "title": "Member secret" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let private_member_id = private_member_doc["id"].as_str().unwrap();

    let (st, foreign_doc) = env
        .post(
            &other_owner,
            "/v1/workspace/assets",
            json!({ "kind": "doc", "title": "Foreign spec" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let foreign_id = foreign_doc["id"].as_str().unwrap();

    let (st, trashed_doc) = env
        .post(
            &env.owner,
            "/v1/workspace/assets",
            json!({ "kind": "doc", "title": "Trashed spec" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let trashed_id = trashed_doc["id"].as_str().unwrap();
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/workspace/assets/{trashed_id}/trash"),
            json!({})
        )
        .await
        .0,
        StatusCode::OK
    );

    // Unreadable, foreign, trashed, and missing ids all return 404 not_found.
    let missing_id = Uuid::now_v7().to_string();
    for bad_id in [private_member_id, foreign_id, trashed_id, &missing_id] {
        let (st, body) = env
            .post(
                &env.owner,
                &format!("/v1/features/{feat_id}/documents"),
                json!({ "sourceId": bad_id, "revision": "v1", "title": "Ignored" }),
            )
            .await;
        assert_eq!(st, StatusCode::NOT_FOUND, "bad_id={bad_id}");
        assert_eq!(error_code(&body), "not_found");
    }

    // Readable asset succeeds and returns the live title instead of the caller-supplied title.
    let doc_key = Uuid::now_v7().to_string();
    let doc_body = json!({ "sourceId": readable_id, "revision": "v1", "title": "Spoofed" });
    let (st, added) = env
        .req(
            &env.owner,
            "POST",
            &format!("/v1/features/{feat_id}/documents"),
            Some(doc_body.clone()),
            Some(&doc_key),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(added["title"], json!("Original spec"));

    // Rename the asset; list, detail, and idempotent replay all reflect the live title.
    let (st, _) = env
        .patch(
            &env.owner,
            &format!("/v1/workspace/assets/{readable_id}"),
            json!({ "title": "Renamed spec" }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);

    let (st, list_owner) = env
        .get(&env.owner, &format!("/v1/features/{feat_id}/documents"))
        .await;
    assert_eq!(st, StatusCode::OK);
    let rows = list_owner["data"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["title"], json!("Renamed spec"));

    let (st, detail_owner) = env
        .get(&env.owner, &format!("/v1/features/{feat_id}"))
        .await;
    assert_eq!(st, StatusCode::OK);
    let detail_docs = detail_owner["documents"].as_array().unwrap();
    assert_eq!(detail_docs.len(), 1);
    assert_eq!(detail_docs[0]["title"], json!("Renamed spec"));

    // Member who cannot read the asset sees an empty list and empty feature.documents.
    let (st, list_member) = env
        .get(&member, &format!("/v1/features/{feat_id}/documents"))
        .await;
    assert_eq!(st, StatusCode::OK);
    assert!(list_member["data"].as_array().unwrap().is_empty());

    let (st, detail_member) = env.get(&member, &format!("/v1/features/{feat_id}")).await;
    assert_eq!(st, StatusCode::OK);
    assert!(detail_member["documents"].as_array().unwrap().is_empty());

    // Idempotent replay while readable returns the live title.
    let (st, replayed) = env
        .req(
            &env.owner,
            "POST",
            &format!("/v1/features/{feat_id}/documents"),
            Some(doc_body.clone()),
            Some(&doc_key),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(replayed["title"], json!("Renamed spec"));

    // Pagination skips unreadable rows: add a second doc shared via a feature doc row and page.
    let (st, second_doc) = env
        .post(
            &env.owner,
            "/v1/workspace/assets",
            json!({ "kind": "doc", "title": "Second spec" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let second_id = second_doc["id"].as_str().unwrap();
    let (st, _) = env
        .post(
            &env.owner,
            &format!("/v1/features/{feat_id}/documents"),
            json!({ "sourceId": second_id, "revision": "v1", "title": "" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, page1) = env
        .get(
            &env.owner,
            &format!("/v1/features/{feat_id}/documents?limit=1"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(page1["data"].as_array().unwrap().len(), 1);
    let cursor = page1["nextCursor"].as_str().unwrap();
    let (st, page2) = env
        .get(
            &env.owner,
            &format!("/v1/features/{feat_id}/documents?limit=1&cursor={cursor}"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(page2["data"].as_array().unwrap().len(), 1);
    assert!(page2["nextCursor"].is_null());

    // Trashing the first asset hides it from reads AND blocks idempotent replay (404 not_found).
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/workspace/assets/{readable_id}/trash"),
            json!({})
        )
        .await
        .0,
        StatusCode::OK
    );
    let (st, list_after_trash) = env
        .get(&env.owner, &format!("/v1/features/{feat_id}/documents"))
        .await;
    assert_eq!(st, StatusCode::OK);
    let remaining = list_after_trash["data"].as_array().unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0]["title"], json!("Second spec"));

    let (st, replay_body) = env
        .req(
            &env.owner,
            "POST",
            &format!("/v1/features/{feat_id}/documents"),
            Some(doc_body),
            Some(&doc_key),
        )
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(error_code(&replay_body), "not_found");

    // Purging the trashed asset cascades and removes the feature_documents row.
    let (st, _) = env
        .delete(&env.owner, &format!("/v1/workspace/assets/{readable_id}"))
        .await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    let mut tx = env.pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('achilles.work_org', $1, true)")
        .bind(env.org_id.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM feature_documents WHERE org_id = $1 AND source_id = $2",
    )
    .bind(env.org_id)
    .bind(Uuid::parse_str(readable_id).unwrap())
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(count, 0);

    env.finish().await;
}

#[tokio::test]
async fn feature_documents_keyset_paging_survives_trash_and_hidden_rows() {
    let env = Env::new().await;
    let member = env.invite("member@acme.test", OrgRole::Member).await;

    let (st, prod) = env
        .post(
            &env.owner,
            "/v1/products",
            json!({
                "name": "Paging",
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

    let (st, feat) = env
        .post(
            &env.owner,
            &format!("/v1/products/{prod_id}/features"),
            json!({
                "name": "Keyset",
                "description": "",
                "areaId": null,
                "parentId": null,
                "ownerId": env.owner.id,
                "stage": "planned",
                "dependencyIds": []
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let feat_id = feat["id"].as_str().unwrap();

    // limit=0 returns 400 invalid_request.
    let (st, body) = env
        .get(
            &env.owner,
            &format!("/v1/features/{feat_id}/documents?limit=0"),
        )
        .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(error_code(&body), "invalid_request");

    // Link four documents: doc 0..3 (doc 0 is trashed after page 1; doc 2 stays private to owner).
    let mut asset_ids = Vec::new();
    let mut doc_ids = Vec::new();
    for i in 0..4 {
        let (st, asset) = env
            .post(
                &env.owner,
                "/v1/workspace/assets",
                json!({ "kind": "doc", "title": format!("Doc {i}") }),
            )
            .await;
        assert_eq!(st, StatusCode::CREATED);
        let aid = asset["id"].as_str().unwrap().to_owned();
        let (st, doc) = env
            .post(
                &env.owner,
                &format!("/v1/features/{feat_id}/documents"),
                json!({ "sourceId": aid, "revision": "v1", "title": "" }),
            )
            .await;
        assert_eq!(st, StatusCode::CREATED);
        doc_ids.push(doc["id"].as_str().unwrap().to_owned());
        asset_ids.push(aid);
    }

    // Page with limit=1; trash doc 0 right after page 1; every other doc appears once.
    let (st, p1) = env
        .get(
            &env.owner,
            &format!("/v1/features/{feat_id}/documents?limit=1"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let first_id = p1["data"][0]["id"].as_str().unwrap().to_owned();
    assert_eq!(first_id, doc_ids[0]);
    let mut cursor = p1["nextCursor"].as_str().unwrap().to_owned();
    assert_eq!(cursor, first_id);

    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/workspace/assets/{}/trash", asset_ids[0]),
            json!({})
        )
        .await
        .0,
        StatusCode::OK
    );

    let mut seen_after = Vec::new();
    loop {
        let (st, page) = env
            .get(
                &env.owner,
                &format!("/v1/features/{feat_id}/documents?limit=1&cursor={cursor}"),
            )
            .await;
        assert_eq!(st, StatusCode::OK);
        let rows = page["data"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        seen_after.push(rows[0]["id"].as_str().unwrap().to_owned());
        match page["nextCursor"].as_str() {
            Some(next) => cursor = next.to_owned(),
            None => break,
        }
    }
    assert_eq!(seen_after, doc_ids[1..]);

    // Hidden rows in between: share docs 1 and 3 with member via Workspace grants (leaving doc 2 private).
    for idx in [1usize, 3usize] {
        let (st, _) = env
            .post(
                &env.owner,
                &format!("/v1/workspace/assets/{}/grants", asset_ids[idx]),
                json!({ "email": "member@acme.test", "role": "viewer" }),
            )
            .await;
        assert_eq!(st, StatusCode::CREATED);
    }

    let (st, mp1) = env
        .get(
            &member,
            &format!("/v1/features/{feat_id}/documents?limit=1"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let m1_rows = mp1["data"].as_array().unwrap();
    assert_eq!(m1_rows.len(), 1);
    assert_eq!(m1_rows[0]["id"], json!(doc_ids[1]));
    let m_cursor = mp1["nextCursor"].as_str().unwrap();
    let (st, mp2) = env
        .get(
            &member,
            &format!("/v1/features/{feat_id}/documents?limit=1&cursor={m_cursor}"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let m2_rows = mp2["data"].as_array().unwrap();
    assert_eq!(m2_rows.len(), 1);
    assert_eq!(m2_rows[0]["id"], json!(doc_ids[3]));
    assert!(mp2["nextCursor"].is_null());

    // limit=2 returns both readable documents in one page for member.
    let (st, m_all) = env
        .get(
            &member,
            &format!("/v1/features/{feat_id}/documents?limit=2"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let ids: Vec<&str> = m_all["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec![doc_ids[1].as_str(), doc_ids[3].as_str()]);
    assert!(m_all["nextCursor"].is_null());

    env.finish().await;
}

#[tokio::test]
async fn feature_documents_paging_crosses_second_batch() {
    let env = Env::new().await;
    let member = env.invite("reader@acme.test", OrgRole::Member).await;

    let (st, prod) = env
        .post(
            &env.owner,
            "/v1/products",
            json!({
                "name": "Batch Paging",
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

    let (st, feat) = env
        .post(
            &env.owner,
            &format!("/v1/products/{prod_id}/features"),
            json!({
                "name": "Batches",
                "description": "",
                "areaId": null,
                "parentId": null,
                "ownerId": env.owner.id,
                "stage": "planned",
                "dependencyIds": []
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let feat_id = feat["id"].as_str().unwrap();

    // 17 hidden documents fill the first batch (16 rows for limit=1) and spill into the second.
    let mut asset_ids = Vec::new();
    let mut doc_ids = Vec::new();
    for i in 0..19 {
        let (st, asset) = env
            .post(
                &env.owner,
                "/v1/workspace/assets",
                json!({ "kind": "doc", "title": format!("Batch Doc {i}") }),
            )
            .await;
        assert_eq!(st, StatusCode::CREATED);
        let aid = asset["id"].as_str().unwrap().to_owned();
        let (st, doc) = env
            .post(
                &env.owner,
                &format!("/v1/features/{feat_id}/documents"),
                json!({ "sourceId": aid, "revision": "v1", "title": "" }),
            )
            .await;
        assert_eq!(st, StatusCode::CREATED);
        doc_ids.push(doc["id"].as_str().unwrap().to_owned());
        asset_ids.push(aid);
    }

    // Grant viewer access only to the last two documents (indexes 17 and 18).
    for idx in [17usize, 18usize] {
        let (st, _) = env
            .post(
                &env.owner,
                &format!("/v1/workspace/assets/{}/grants", asset_ids[idx]),
                json!({ "email": "reader@acme.test", "role": "viewer" }),
            )
            .await;
        assert_eq!(st, StatusCode::CREATED);
    }

    let (st, p1) = env
        .get(
            &member,
            &format!("/v1/features/{feat_id}/documents?limit=1"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let rows1 = p1["data"].as_array().unwrap();
    assert_eq!(rows1.len(), 1);
    assert_eq!(rows1[0]["id"], json!(doc_ids[17]));
    let cursor = p1["nextCursor"].as_str().unwrap();
    assert_eq!(cursor, doc_ids[17]);

    let (st, p2) = env
        .get(
            &member,
            &format!("/v1/features/{feat_id}/documents?limit=1&cursor={cursor}"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let rows2 = p2["data"].as_array().unwrap();
    assert_eq!(rows2.len(), 1);
    assert_eq!(rows2[0]["id"], json!(doc_ids[18]));
    assert!(p2["nextCursor"].is_null());

    env.finish().await;
}
