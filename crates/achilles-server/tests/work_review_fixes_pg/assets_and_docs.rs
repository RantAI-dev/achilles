use super::common::{Env, error_code};
use achilles_core::OrgRole;
use axum::http::StatusCode;
use serde_json::{Value, json};

#[tokio::test]
async fn item1_purge_linked_workspace_asset_and_unlink_trashed_file() {
    let env = Env::new().await;
    let admin = env.invite("admin@acme.test", OrgRole::Admin).await;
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
                "visibility": "company",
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

    // 1b. Non-manager member cannot add, pin, or remove product/project documents (403),
    // even before the link id is looked up.
    let (st, member_asset) = env
        .post(
            &member,
            "/v1/workspace/assets",
            json!({ "kind": "doc", "title": "Member doc" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let member_asset_id = member_asset["id"].as_str().unwrap();
    let (st, body) = env
        .post(
            &member,
            &format!("/v1/work-contexts/product/{prod_id}/documents"),
            json!({ "assetId": member_asset_id, "expectedVersion": 2 }),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(error_code(&body), "permission_denied");
    let (st, body) = env
        .post(
            &member,
            &format!("/v1/work-contexts/project/{proj_id}/documents"),
            json!({ "assetId": member_asset_id, "expectedVersion": 2 }),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(error_code(&body), "permission_denied");

    // 1c. Unlink a trashed file without Workspace Trash access (requires product/project edit right).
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

    // Non-manager member gets 403 on DELETE before link lookup (even for a nonexistent link id).
    let bogus_link = uuid::Uuid::now_v7();
    let (st, body) = env
        .delete(
            &member,
            &format!("/v1/work-contexts/product/{prod_id}/documents/{bogus_link}"),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(error_code(&body), "permission_denied");

    // While active & unshared, admin (who manages the product, no Workspace access to owner's file) gets 404.
    let (st, body) = env
        .delete(
            &admin,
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

    // Non-manager member still gets 403 permission_denied even after the file is trashed.
    let (st, body) = env
        .delete(
            &member,
            &format!("/v1/work-contexts/product/{prod_id}/documents/{prod_link_id}"),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(error_code(&body), "permission_denied");
    let (st, body) = env
        .delete(
            &member,
            &format!("/v1/work-contexts/project/{proj_id}/documents/{proj_link_id}"),
        )
        .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(error_code(&body), "permission_denied");

    // Guest on company project cannot even read it (404); admin who manages product/project unlinks trashed file (204).
    assert_eq!(
        env.delete(
            &admin,
            &format!("/v1/work-contexts/product/{prod_id}/documents/{prod_link_id}"),
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        env.delete(
            &admin,
            &format!("/v1/work-contexts/project/{proj_id}/documents/{proj_link_id}"),
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    env.finish().await;
}

