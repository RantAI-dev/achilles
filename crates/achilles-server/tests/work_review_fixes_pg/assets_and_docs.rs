use super::common::{Env, error_code};
use achilles_core::OrgRole;
use axum::http::StatusCode;
use serde_json::{Value, json};

#[tokio::test]
async fn item1_purge_linked_workspace_asset_and_unlink_trashed_file() {
    let env = Env::new().await;
    let member = env.invite("member@acme.test", OrgRole::Member).await;
    let guest = env.invite("guest@acme.test", OrgRole::Guest).await;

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

    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "PRG",
                "name": "Purge Test",
                "description": "",
                "color": "#2563eb",
                "visibility": "private",
                "leadId": env.owner.id,
                "ownerTeamId": null,
                "memberIds": [guest.id],
                "targetOn": null
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let proj_id = proj["id"].as_str().unwrap();

    // 1a. Purge a Workspace file linked to BOTH product and project -> must return 204, not 500.
    let (st, asset1) = env
        .post(
            &env.owner,
            "/v1/workspace/assets",
            json!({ "kind": "doc", "title": "To purge" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let asset1_id = asset1["id"].as_str().unwrap();
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-contexts/product/{prod_id}/documents"),
            json!({ "assetId": asset1_id, "expectedVersion": 1 }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/work-contexts/project/{proj_id}/documents"),
            json!({ "assetId": asset1_id, "expectedVersion": 1 }),
        )
        .await
        .0,
        StatusCode::CREATED
    );
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/workspace/assets/{asset1_id}/trash"),
            json!({}),
        )
        .await
        .0,
        StatusCode::OK
    );
    let (purge_status, _) = env
        .delete(&env.owner, &format!("/v1/workspace/assets/{asset1_id}"))
        .await;
    assert_eq!(purge_status, StatusCode::NO_CONTENT);

    // 1b. Unlink a trashed file without Workspace access to the file.
    let (st, asset2) = env
        .post(
            &env.owner,
            "/v1/workspace/assets",
            json!({ "kind": "doc", "title": "Private trashed doc" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let asset2_id = asset2["id"].as_str().unwrap();
    let (st, prod_link) = env
        .post(
            &env.owner,
            &format!("/v1/work-contexts/product/{prod_id}/documents"),
            json!({ "assetId": asset2_id, "expectedVersion": 2 }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let prod_link_id = prod_link["id"].as_str().unwrap();
    let (st, proj_link) = env
        .post(
            &env.owner,
            &format!("/v1/work-contexts/project/{proj_id}/documents"),
            json!({ "assetId": asset2_id, "expectedVersion": 2 }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let proj_link_id = proj_link["id"].as_str().unwrap();

    // While active & unshared, member without asset access still gets 404.
    let (st, body) = env
        .delete(
            &member,
            &format!("/v1/work-contexts/product/{prod_id}/documents/{prod_link_id}"),
        )
        .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(error_code(&body), "not_found");

    // Owner moves asset2 to Trash.
    assert_eq!(
        env.post(
            &env.owner,
            &format!("/v1/workspace/assets/{asset2_id}/trash"),
            json!({}),
        )
        .await
        .0,
        StatusCode::OK
    );

    // Guest (cannot manage project documents) still gets 403 permission_denied.
    let (st, body) = env
        .delete(
            &guest,
            &format!("/v1/work-contexts/project/{proj_id}/documents/{proj_link_id}"),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(error_code(&body), "permission_denied");

    // Member (can manage company product documents, no Trash access to owner's My Drive file) succeeds!
    assert_eq!(
        env.delete(
            &member,
            &format!("/v1/work-contexts/product/{prod_id}/documents/{prod_link_id}"),
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    env.finish().await;
}

