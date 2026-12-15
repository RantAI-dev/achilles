//! Hierarchical ReBAC contract tests (W4-1): recursive usersets, `parent` inheritance,
//! cycles, depth limit (16 edges), cross-org isolation, guest `DirectAndParent` isolation,
//! strict `My Drive` zero-admin-bypass, and hierarchical delete revocation.
//! Written by the lead before the build; do not edit to make a test pass.

use achilles_perm::SubjectType;

use super::{Harness, check, grant, grant_set, guest, id, link, list, obj, org, subject, user};

pub async fn nested_usersets_are_followed<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    let team = obj("team", 2);
    let group = obj("group", 3);
    for kind in [SubjectType::User, SubjectType::Bot, SubjectType::Agent] {
        h.write(org(1), &[grant(&group, "member", subject(kind, 10))])
            .await
            .unwrap();
    }
    h.write(
        org(1),
        &[
            grant_set(&doc, "viewer", &team, "member"),
            grant_set(&team, "member", &group, "member"),
        ],
    )
    .await
    .unwrap();
    for kind in [SubjectType::User, SubjectType::Bot, SubjectType::Agent] {
        assert!(
            check(h, org(1), subject(kind, 10), "viewer", &doc).await,
            "{kind:?} through doc -> team -> group"
        );
        assert_eq!(
            list(h, org(1), subject(kind, 10), "viewer", "doc").await,
            vec![doc.id()]
        );
    }
    assert!(
        !check(h, org(1), user(11), "viewer", &doc).await,
        "unrelated user is denied"
    );
}

pub async fn nested_userset_relation_must_match<H: Harness>(h: &H) {
    let doc = obj("doc", 1);
    let team = obj("team", 2);
    let group = obj("group", 3);
    h.write(
        org(1),
        &[
            grant_set(&doc, "viewer", &team, "member"),
            grant_set(&team, "lead", &group, "member"),
            grant(&group, "member", user(10)),
        ],
    )
    .await
    .unwrap();
    assert!(check(h, org(1), user(10), "lead", &team).await);
    assert!(
        !check(h, org(1), user(10), "viewer", &doc).await,
        "team#lead does not satisfy team#member"
    );
    assert!(list(h, org(1), user(10), "viewer", "doc").await.is_empty());
}

pub async fn parent_inherits_viewer_commenter_editor_only<H: Harness>(h: &H) {
    let space = obj("space", 2);
    let doc = obj("doc", 1);
    h.write(
        org(1),
        &[
            link(&doc, "parent", &space),
            grant(&space, "viewer", user(10)),
            grant(&space, "commenter", user(11)),
            grant(&space, "editor", user(12)),
        ],
    )
    .await
    .unwrap();

    for (who, allowed_rel, denied_rel) in [
        (user(10), "viewer", "editor"),
        (user(11), "commenter", "viewer"),
        (user(12), "editor", "viewer"),
    ] {
        assert!(
            check(h, org(1), who, allowed_rel, &doc).await,
            "{who} inherits {allowed_rel} from space"
        );
        assert_eq!(
            list(h, org(1), who, allowed_rel, "doc").await,
            vec![doc.id()]
        );
        assert!(
            !check(h, org(1), who, denied_rel, &doc).await,
            "{allowed_rel} must not imply {denied_rel}"
        );
        assert!(list(h, org(1), who, denied_rel, "doc").await.is_empty());
        assert!(
            !check(h, org(1), who, "parent", &doc).await,
            "parent relation itself is never inherited"
        );
    }
}

pub async fn owner_and_non_inherited_relations_do_not_inherit_through_parent<H: Harness>(h: &H) {
    let space = obj("space", 2);
    let doc = obj("doc", 1);
    h.write(
        org(1),
        &[
            link(&doc, "parent", &space),
            grant(&space, "owner", user(10)),
            grant(&space, "manager", user(10)),
            grant(&space, "member", user(10)),
            grant(&space, "lead", user(10)),
        ],
    )
    .await
    .unwrap();

    for rel_name in ["owner", "manager", "member", "lead", "parent"] {
        assert!(
            !check(h, org(1), user(10), rel_name, &doc).await,
            "{rel_name} must not inherit through parent"
        );
        assert!(
            list(h, org(1), user(10), rel_name, "doc").await.is_empty(),
            "list_objects must not inherit {rel_name}"
        );
    }
}

pub async fn non_parent_object_subject_tuples_grant_nothing<H: Harness>(h: &H) {
    let space = obj("space", 2);
    let doc = obj("doc", 1);
    h.write(
        org(1),
        &[
            link(&doc, "viewer", &space),
            link(&doc, "folder", &space),
            grant(&space, "viewer", user(10)),
        ],
    )
    .await
    .unwrap();

    assert!(check(h, org(1), user(10), "viewer", &space).await);
    assert!(!check(h, org(1), user(10), "viewer", &doc).await);
    assert!(list(h, org(1), user(10), "viewer", "doc").await.is_empty());
    assert!(!check(h, org(1), user(10), "folder", &doc).await);
    assert!(list(h, org(1), user(10), "folder", "doc").await.is_empty());
}

pub async fn team_space_asset_and_group_chains<H: Harness>(h: &H) {
    let group = obj("group", 30);
    let team = obj("team", 20);
    let space = obj("space", 10);
    let asset_a = obj("asset", 1);
    let asset_b = obj("asset", 2);

    h.write(
        org(1),
        &[
            grant(&group, "member", user(100)),
            grant_set(&team, "member", &group, "member"),
            grant(&team, "member", user(101)),
            grant_set(&space, "editor", &team, "member"),
            grant_set(&space, "viewer", &team, "member"),
            link(&asset_a, "parent", &space),
            link(&asset_b, "parent", &space),
        ],
    )
    .await
    .unwrap();

    for who in [user(100), user(101)] {
        for rel_name in ["editor", "viewer"] {
            assert!(
                check(h, org(1), who, rel_name, &asset_a).await,
                "{who} reaches asset_a {rel_name}"
            );
            assert!(
                check(h, org(1), who, rel_name, &asset_b).await,
                "{who} reaches asset_b {rel_name}"
            );
            assert_eq!(
                list(h, org(1), who, rel_name, "asset").await,
                vec![id(1), id(2)]
            );
        }
        assert!(!check(h, org(1), who, "owner", &asset_a).await);
    }

    assert!(!check(h, org(1), user(102), "viewer", &asset_a).await);
    assert!(
        list(h, org(1), user(102), "viewer", "asset")
            .await
            .is_empty()
    );
}

pub async fn canonical_workspace_ladder_works_within_depth_budget<H: Harness>(h: &H) {
    // Deepest realistic W4-2a chain (7 edges):
    // nested_group#member -> group#member -> team#member -> space#manager
    // -> space#editor -> space#commenter -> space#viewer -> asset#viewer (via parent).
    let nested_group = obj("group", 40);
    let group = obj("group", 41);
    let team = obj("team", 42);
    let space = obj("space", 43);
    let asset = obj("asset", 44);

    h.write(
        org(1),
        &[
            grant(&nested_group, "member", user(50)),
            grant_set(&group, "member", &nested_group, "member"),
            grant_set(&team, "member", &group, "member"),
            grant_set(&space, "manager", &team, "member"),
            grant_set(&space, "editor", &space, "manager"),
            grant_set(&space, "commenter", &space, "editor"),
            grant_set(&space, "viewer", &space, "commenter"),
            link(&asset, "parent", &space),
        ],
    )
    .await
    .unwrap();

    for rel_name in ["editor", "commenter", "viewer"] {
        assert!(
            check(h, org(1), user(50), rel_name, &asset).await,
            "canonical ladder grants {rel_name} on asset"
        );
        assert_eq!(
            list(h, org(1), user(50), rel_name, "asset").await,
            vec![asset.id()]
        );
    }
    assert!(
        !check(h, org(1), user(50), "manager", &asset).await,
        "manager does not inherit across parent"
    );
}

pub async fn multi_level_parent_chain_inherits<H: Harness>(h: &H) {
    let root = obj("space", 1);
    let mid = obj("folder", 2);
    let leaf = obj("doc", 3);
    h.write(
        org(1),
        &[
            grant(&root, "viewer", user(10)),
            link(&mid, "parent", &root),
            link(&leaf, "parent", &mid),
        ],
    )
    .await
    .unwrap();

    assert!(check(h, org(1), user(10), "viewer", &leaf).await);
    assert_eq!(
        list(h, org(1), user(10), "viewer", "doc").await,
        vec![leaf.id()]
    );
}

pub async fn cycles_in_parent_userset_and_mixed_graphs_terminate<H: Harness>(h: &H) {
    // 1. Parent cycle without grant, plus a side branch with grant.
    let a = obj("doc", 1);
    let b = obj("doc", 2);
    let c = obj("doc", 3);
    let s = obj("space", 4);
    h.write(
        org(1),
        &[
            link(&a, "parent", &b),
            link(&b, "parent", &a),
            link(&c, "parent", &b),
            link(&b, "parent", &s),
            grant(&s, "viewer", user(10)),
        ],
    )
    .await
    .unwrap();
    assert!(!check(h, org(1), user(11), "viewer", &a).await);
    assert!(list(h, org(1), user(11), "viewer", "doc").await.is_empty());
    assert!(check(h, org(1), user(10), "viewer", &a).await);
    assert!(check(h, org(1), user(10), "viewer", &c).await);
    assert_eq!(
        list(h, org(1), user(10), "viewer", "doc").await,
        vec![id(1), id(2), id(3)]
    );

    // 2. Userset cycle without grant, and with grant.
    let g1 = obj("group", 10);
    let g2 = obj("group", 11);
    let doc = obj("doc", 12);
    h.write(
        org(1),
        &[
            grant_set(&g1, "member", &g2, "member"),
            grant_set(&g2, "member", &g1, "member"),
            grant_set(&doc, "editor", &g1, "member"),
            grant(&g2, "member", user(20)),
        ],
    )
    .await
    .unwrap();
    assert!(!check(h, org(1), user(21), "editor", &doc).await);
    assert!(check(h, org(1), user(20), "editor", &doc).await);
    assert_eq!(
        list(h, org(1), user(20), "editor", "doc").await,
        vec![doc.id()]
    );

    // 3. Mixed parent + userset cycle.
    let sp1 = obj("space", 20);
    let sp2 = obj("space", 21);
    h.write(
        org(1),
        &[
            link(&sp1, "parent", &sp2),
            grant_set(&sp2, "viewer", &sp1, "viewer"),
        ],
    )
    .await
    .unwrap();
    assert!(!check(h, org(1), user(30), "viewer", &sp1).await);
}

pub async fn depth_limit_is_exact_at_sixteen_edges<H: Harness>(h: &H) {
    // 1. Userset chain of 17 edges: nodes 0..=17 where node 0 has direct grant.
    // Distance from node 0 to node k is k edges: k=16 grants, k=17 denies.
    let mut tuples = vec![grant(&obj("group", 100), "member", user(10))];
    for step in 1_u128..=17 {
        tuples.push(grant_set(
            &obj("group", 100 + step),
            "member",
            &obj("group", 100 + step - 1),
            "member",
        ));
    }
    h.write(org(1), &tuples).await.unwrap();

    assert!(
        check(h, org(1), user(10), "member", &obj("group", 116)).await,
        "16 userset edges grant"
    );
    assert!(
        !check(h, org(1), user(10), "member", &obj("group", 117)).await,
        "17 userset edges deny"
    );
    let listed_groups = list(h, org(1), user(10), "member", "group").await;
    assert!(listed_groups.contains(&id(116)));
    assert!(!listed_groups.contains(&id(117)));

    // 2. Parent chain of 17 edges for both non-guest and guest.
    let mut parent_tuples = vec![
        grant(&obj("space", 200), "viewer", user(20)),
        grant(&obj("space", 200), "viewer", guest(21)),
    ];
    for step in 1_u128..=17 {
        parent_tuples.push(link(
            &obj("space", 200 + step),
            "parent",
            &obj("space", 200 + step - 1),
        ));
    }
    h.write(org(1), &parent_tuples).await.unwrap();

    for who in [user(20), guest(21)] {
        assert!(
            check(h, org(1), who, "viewer", &obj("space", 216)).await,
            "{who}: 16 parent edges grant"
        );
        assert!(
            !check(h, org(1), who, "viewer", &obj("space", 217)).await,
            "{who}: 17 parent edges deny"
        );
        let listed_spaces = list(h, org(1), who, "viewer", "space").await;
        assert!(listed_spaces.contains(&id(216)));
        assert!(!listed_spaces.contains(&id(217)));
    }
}

pub async fn parent_and_nested_userset_in_another_org_never_link<H: Harness>(h: &H) {
    let space = obj("space", 1);
    let doc = obj("doc", 2);
    let team = obj("team", 3);
    let group = obj("group", 4);

    // Parent in org 1, grant on space in org 2 -> neither user nor guest gets access in org 1.
    h.write(org(1), &[link(&doc, "parent", &space)])
        .await
        .unwrap();
    h.write(
        org(2),
        &[
            grant(&space, "viewer", user(10)),
            grant(&space, "viewer", guest(20)),
        ],
    )
    .await
    .unwrap();
    for who in [user(10), guest(20)] {
        assert!(!check(h, org(1), who, "viewer", &doc).await);
        assert!(list(h, org(1), who, "viewer", "doc").await.is_empty());
    }

    // Reverse: grant on space in org 1, parent link in org 2 -> denied in both orgs.
    let space_b = obj("space", 5);
    let doc_b = obj("doc", 6);
    h.write(
        org(1),
        &[
            grant(&space_b, "viewer", user(10)),
            grant(&space_b, "viewer", guest(20)),
        ],
    )
    .await
    .unwrap();
    h.write(org(2), &[link(&doc_b, "parent", &space_b)])
        .await
        .unwrap();
    for who in [user(10), guest(20)] {
        assert!(!check(h, org(1), who, "viewer", &doc_b).await);
        assert!(!check(h, org(2), who, "viewer", &doc_b).await);
        assert!(list(h, org(1), who, "viewer", "doc").await.is_empty());
        assert!(list(h, org(2), who, "viewer", "doc").await.is_empty());
    }

    // Multi-hop userset with middle hop in org 2.
    h.write(
        org(1),
        &[
            grant_set(&doc, "editor", &team, "member"),
            grant(&group, "member", user(10)),
        ],
    )
    .await
    .unwrap();
    h.write(org(2), &[grant_set(&team, "member", &group, "member")])
        .await
        .unwrap();
    assert!(!check(h, org(1), user(10), "editor", &doc).await);
    assert!(list(h, org(1), user(10), "editor", "doc").await.is_empty());
}

pub async fn guest_inherits_explicit_space_parent_but_never_usersets<H: Harness>(h: &H) {
    let private_space = obj("space", 1);
    let ladder_space = obj("space", 4);
    let company_space = obj("space", 2);
    let team = obj("team", 3);
    let doc_private = obj("doc", 10);
    let doc_ladder = obj("doc", 12);
    let doc_company = obj("doc", 11);

    h.write(
        org(1),
        &[
            // Explicit guest viewer + commenter on private_space (no userset).
            grant(&private_space, "viewer", guest(20)),
            grant(&private_space, "commenter", guest(20)),
            grant(&private_space, "owner", guest(20)),
            // Reverse userset on private_space: guest must NOT expand usersets.
            grant_set(&private_space, "editor", &private_space, "viewer"),
            link(&doc_private, "parent", &private_space),
            // Forward canonical Space ladder: space#viewer@space#editor + space#editor@guest.
            // Guest inherits editor via parent, but must NOT expand the viewer userset.
            grant(&ladder_space, "editor", guest(20)),
            grant_set(&ladder_space, "viewer", &ladder_space, "editor"),
            link(&doc_ladder, "parent", &ladder_space),
            // Company/team space via userset: guest must NOT reach it.
            grant_set(&company_space, "viewer", &team, "member"),
            link(&doc_company, "parent", &company_space),
        ],
    )
    .await
    .unwrap();

    // Inherited through parent for explicit viewer/commenter.
    assert!(check(h, org(1), guest(20), "viewer", &doc_private).await);
    assert!(check(h, org(1), guest(20), "commenter", &doc_private).await);
    assert_eq!(
        list(h, org(1), guest(20), "viewer", "doc").await,
        vec![doc_private.id()]
    );
    assert_eq!(
        list(h, org(1), guest(20), "commenter", "doc").await,
        vec![doc_private.id()]
    );

    // Owner is never inherited through parent.
    assert!(!check(h, org(1), guest(20), "owner", &doc_private).await);
    assert!(list(h, org(1), guest(20), "owner", "doc").await.is_empty());

    // Reverse userset on private_space is never expanded for a guest.
    assert!(!check(h, org(1), guest(20), "editor", &private_space).await);
    assert!(!check(h, org(1), guest(20), "editor", &doc_private).await);

    // Forward canonical Space ladder: editor inherits through parent, viewer userset does not.
    assert!(check(h, org(1), guest(20), "editor", &doc_ladder).await);
    assert_eq!(
        list(h, org(1), guest(20), "editor", "doc").await,
        vec![doc_ladder.id()]
    );
    assert!(!check(h, org(1), guest(20), "viewer", &ladder_space).await);
    assert!(!check(h, org(1), guest(20), "viewer", &doc_ladder).await);

    // Team/company space is unreachable.
    assert!(!check(h, org(1), guest(20), "viewer", &doc_company).await);
}

pub async fn my_drive_has_zero_admin_bypass<H: Harness>(h: &H) {
    let org_obj = obj("org", 1);
    let team = obj("team", 2);
    let company_space = obj("space", 3);
    let my_drive_asset = obj("asset", 99);
    let org_owner = user(1);
    let alice = user(2);
    let invited_guest = guest(3);

    h.write(
        org(1),
        &[
            // Org owner holds every elevated org, team, and space relation.
            grant(&org_obj, "owner", org_owner),
            grant(&org_obj, "admin", org_owner),
            grant(&org_obj, "member", org_owner),
            grant(&team, "lead", org_owner),
            grant(&team, "member", org_owner),
            grant(&company_space, "manager", org_owner),
            grant(&company_space, "editor", org_owner),
            grant(&company_space, "commenter", org_owner),
            grant(&company_space, "viewer", org_owner),
            // Alice's My Drive asset: NO parent tuple; only Alice and an explicitly invited guest.
            grant(&my_drive_asset, "owner", alice),
            grant(&my_drive_asset, "editor", alice),
            grant(&my_drive_asset, "commenter", alice),
            grant(&my_drive_asset, "viewer", alice),
            grant(&my_drive_asset, "viewer", invited_guest),
        ],
    )
    .await
    .unwrap();

    for rel_name in ["viewer", "commenter", "editor", "owner"] {
        assert!(
            !check(h, org(1), org_owner, rel_name, &my_drive_asset).await,
            "org owner must be refused {rel_name} on Alice's My Drive asset"
        );
        assert!(
            list(h, org(1), org_owner, rel_name, "asset")
                .await
                .is_empty(),
            "org owner list_objects must not include Alice's My Drive asset for {rel_name}"
        );
        assert!(
            check(h, org(1), alice, rel_name, &my_drive_asset).await,
            "Alice keeps {rel_name} on her My Drive asset"
        );
    }

    assert!(check(h, org(1), invited_guest, "viewer", &my_drive_asset).await);
    assert_eq!(
        list(h, org(1), invited_guest, "viewer", "asset").await,
        vec![my_drive_asset.id()]
    );
    assert!(!check(h, org(1), invited_guest, "editor", &my_drive_asset).await);
}

pub async fn delete_revokes_parent_and_nested_group_access<H: Harness>(h: &H) {
    let group = obj("group", 1);
    let team = obj("team", 2);
    let space = obj("space", 3);
    let asset = obj("asset", 4);

    let group_member = grant(&group, "member", user(10));
    let team_group = grant_set(&team, "member", &group, "member");
    let space_team = grant_set(&space, "editor", &team, "member");
    let parent_link = link(&asset, "parent", &space);
    let guest_space = grant(&space, "viewer", guest(20));

    h.write(
        org(1),
        &[
            group_member.clone(),
            team_group,
            space_team,
            parent_link.clone(),
            guest_space.clone(),
        ],
    )
    .await
    .unwrap();

    assert!(check(h, org(1), user(10), "editor", &asset).await);
    assert!(check(h, org(1), guest(20), "viewer", &asset).await);

    // Removing group membership revokes inherited asset access for user(10).
    h.delete(org(1), &[group_member]).await.unwrap();
    assert!(!check(h, org(1), user(10), "editor", &asset).await);
    assert!(
        list(h, org(1), user(10), "editor", "asset")
            .await
            .is_empty()
    );

    // Re-grant directly on space, then remove parent tuple: both user and guest lose asset access.
    h.write(org(1), &[grant(&space, "editor", user(10))])
        .await
        .unwrap();
    assert!(check(h, org(1), user(10), "editor", &asset).await);

    h.delete(org(1), std::slice::from_ref(&parent_link))
        .await
        .unwrap();
    assert!(!check(h, org(1), user(10), "editor", &asset).await);
    assert!(!check(h, org(1), guest(20), "viewer", &asset).await);
    assert!(
        list(h, org(1), guest(20), "viewer", "asset")
            .await
            .is_empty()
    );

    // Re-attach parent, then remove guest's direct space tuple: guest loses access.
    h.write(org(1), &[parent_link]).await.unwrap();
    assert!(check(h, org(1), guest(20), "viewer", &asset).await);
    h.delete(org(1), &[guest_space]).await.unwrap();
    assert!(!check(h, org(1), guest(20), "viewer", &asset).await);
}
