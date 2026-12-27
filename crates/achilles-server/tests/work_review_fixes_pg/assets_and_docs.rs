use super::common::{Env, error_code};
use achilles_auth::OrgRole;
use axum::http::StatusCode;
use serde_json::json;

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

#[tokio::test]
async fn item7_archived_work_item_resource_links_disable_detach() {
    let env = Env::new().await;
    let (st, proj) = env
        .post(
            &env.owner,
            "/v1/projects",
            json!({
                "key": "ARC",
                "name": "Archive Link Test",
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

    let (st, asset) = env
        .post(
            &env.owner,
            "/v1/workspace/assets",
            json!({ "kind": "doc", "title": "Spec" }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let asset_id = asset["id"].as_str().unwrap();

    let (st, item) = env
        .post(
            &env.owner,
            "/v1/work-items",
            json!({
                "title": "Linked item",
                "typeKey": "task",
                "projectId": proj_id,
                "priority": "medium"
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let item_id = item["id"].as_str().unwrap();
    let version = item["version"].as_i64().unwrap();

    let (st, attached) = env
        .post(
            &env.owner,
            &format!("/v1/work-items/{item_id}/resource-links"),
            json!({
                "expectedVersion": version,
                "source": {
                    "sourceModule": "workspace",
                    "resourceType": "document",
                    "resourceId": asset_id
                }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::CREATED);
    let link_id = attached["linkId"].as_str().unwrap();
    let version_after_attach = attached["itemVersion"].as_i64().unwrap();

    // While active, GET reports hasDetachAccess = true.
    let (st, list_active) = env
        .get(
            &env.owner,
            &format!("/v1/work-items/{item_id}/resource-links"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list_active["data"][0]["hasDetachAccess"], true);
    assert_eq!(
        list_active["data"][0]["capabilities"]["hasDetachAccess"],
        true
    );

    // Archive the work item.
    let (st, archived) = env
        .patch(
            &env.owner,
            &format!("/v1/work-items/{item_id}"),
            json!({
                "expectedVersion": version_after_attach,
                "changes": { "isArchived": true }
            }),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    let archived_version = archived["version"].as_i64().unwrap();

    // GET must now report hasDetachAccess = false, matching DELETE returning 409.
    let (st, list_archived) = env
        .get(
            &env.owner,
            &format!("/v1/work-items/{item_id}/resource-links"),
        )
        .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list_archived["data"][0]["hasDetachAccess"], false);
    assert_eq!(
        list_archived["data"][0]["capabilities"]["hasDetachAccess"],
        false
    );

    let (st, del_body) = env
        .delete(
            &env.owner,
            &format!(
                "/v1/work-items/{item_id}/resource-links/{link_id}?expectedVersion={archived_version}"
            ),
        )
        .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(error_code(&del_body), "conflict");

    env.finish().await;
}
