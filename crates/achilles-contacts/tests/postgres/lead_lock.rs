//! A team PATCH that changes the lead locks the team's Spaces first: a lead-only
//! update waits on a held Space lock before rewriting the `team#lead` tuples, and
//! a lead-plus-default update takes the union of Spaces in id order without
//! deadlocking against locks taken in the opposite order.

use std::time::{Duration, Instant};

use achilles_contacts::teams::{CreateTeam, TeamService, UpdateTeam};
use sqlx::PgPool;
use uuid::Uuid;

use super::pg::TestDb;
use super::{member, setup_people, team_svc};

async fn team_space(pool: &PgPool, org_id: Uuid, team_id: Uuid, name: &str) -> Uuid {
    let space_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_spaces \
         (id, org_id, name, visibility, default_access, icon, team_id) \
         VALUES ($1, $2, $3, 'team', 'view', 'layers', $4)",
    )
    .bind(space_id)
    .bind(org_id)
    .bind(name)
    .bind(team_id)
    .execute(pool)
    .await
    .unwrap();
    space_id
}

async fn company_space(pool: &PgPool, org_id: Uuid, name: &str) -> Uuid {
    let space_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO workspace_spaces \
         (id, org_id, name, visibility, default_access, icon) \
         VALUES ($1, $2, $3, 'company', 'view', 'book')",
    )
    .bind(space_id)
    .bind(org_id)
    .bind(name)
    .execute(pool)
    .await
    .unwrap();
    space_id
}

/// Locks the given Space rows `FOR NO KEY UPDATE`, in the order named, in a
/// transaction the caller commits when the staged interleaving is complete.
async fn hold_space_locks<'a>(
    pool: &'a PgPool,
    org_id: Uuid,
    space_ids: &[Uuid],
) -> sqlx::Transaction<'a, sqlx::Postgres> {
    let mut tx = pool.begin().await.unwrap();
    for space_id in space_ids {
        sqlx::query(
            "SELECT id FROM workspace_spaces \
             WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE",
        )
        .bind(org_id)
        .bind(space_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    }
    tx
}

/// Waits until `count` other backends are blocked on a lock: the spawned caller
/// has passed its unlocked checks and is waiting on a held Space row.
async fn wait_until_blocked_count(pool: &PgPool, count: i64) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock' \
               AND pid <> pg_backend_pid()",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting >= count {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "team update never blocked on the held Space lock"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn lead_subject(pool: &PgPool, org_id: Uuid, team_id: Uuid) -> Uuid {
    sqlx::query_scalar(
        "SELECT subject_id FROM permission_tuples \
         WHERE org_id = $1 AND object_type = 'team' AND object_id = $2 AND relation = 'lead'",
    )
    .bind(org_id)
    .bind(team_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn stored_lead(pool: &PgPool, org_id: Uuid, team_id: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT lead_id FROM teams WHERE org_id = $1 AND id = $2")
        .bind(org_id)
        .bind(team_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_lead_only_update_waits_on_a_held_team_space_lock() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let people = setup_people(&pool).await;
    let svc: TeamService = team_svc(&pool);

    let team = svc
        .create(
            &people.owner,
            CreateTeam {
                handle: "locklead".to_owned(),
                name: "Lock Lead".to_owned(),
                description: String::new(),
                lead_id: people.lead.user_id.to_string(),
                member_ids: vec![people.member_a.user_id.to_string()],
                auto_space: false,
            },
        )
        .await
        .unwrap();
    let space_id = team_space(&pool, people.org_id, team.id, "Team Space").await;

    let holder = hold_space_locks(&pool, people.org_id, &[space_id]).await;
    let spawned_svc = svc.clone();
    let owner = people.owner.clone();
    let team_id = team.id;
    let new_lead = people.member_a.user_id;
    let task = tokio::spawn(async move {
        spawned_svc
            .update(
                &owner,
                team_id,
                UpdateTeam {
                    lead_id: Some(Some(new_lead.to_string())),
                    ..UpdateTeam::default()
                },
            )
            .await
    });
    wait_until_blocked_count(&pool, 1).await;

    assert_eq!(
        lead_subject(&pool, people.org_id, team.id).await,
        people.lead.user_id,
        "the lead tuple is not rewritten while the Space lock is held"
    );
    assert_eq!(
        stored_lead(&pool, people.org_id, team.id).await,
        people.lead.user_id,
        "the team row still names the old lead while the update waits"
    );

    holder.commit().await.unwrap();
    let updated = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the lead update finished")
        .expect("the lead update task panicked")
        .unwrap();
    assert_eq!(updated.lead_id, people.member_a.user_id);
    assert_eq!(
        lead_subject(&pool, people.org_id, team.id).await,
        people.member_a.user_id,
        "the lead tuple follows once the Space lock is released"
    );

    db.finish().await;
}

#[tokio::test]
async fn a_lead_and_default_update_takes_the_space_union_in_id_order() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let people = setup_people(&pool).await;
    let svc: TeamService = team_svc(&pool);

    let team = svc
        .create(
            &people.owner,
            CreateTeam {
                handle: "lockunion".to_owned(),
                name: "Lock Union".to_owned(),
                description: String::new(),
                lead_id: people.lead.user_id.to_string(),
                member_ids: vec![people.member_b.user_id.to_string()],
                auto_space: false,
            },
        )
        .await
        .unwrap();
    let team_space_id = team_space(&pool, people.org_id, team.id, "Own Space").await;
    let old_default = company_space(&pool, people.org_id, "Old Default").await;
    let new_default = company_space(&pool, people.org_id, "New Default").await;
    sqlx::query("UPDATE teams SET default_space_id = $1 WHERE org_id = $2 AND id = $3")
        .bind(old_default)
        .bind(people.org_id)
        .bind(team.id)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE workspace_spaces SET is_team_default = true \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(people.org_id)
    .bind(old_default)
    .execute(&pool)
    .await
    .unwrap();

    // Hold every Space in descending id order: the update must still take its
    // union in ascending order and wait, never deadlock.
    let mut held = [team_space_id, old_default, new_default];
    held.sort_unstable_by(|a, b| b.cmp(a));
    let holder = hold_space_locks(&pool, people.org_id, &held).await;

    let spawned_svc = svc.clone();
    let owner = people.owner.clone();
    let team_id = team.id;
    let new_lead = member(&pool, people.org_id, "member").await;
    let task = tokio::spawn(async move {
        spawned_svc
            .update(
                &owner,
                team_id,
                UpdateTeam {
                    lead_id: Some(Some(new_lead.user_id.to_string())),
                    default_space_id: Some(Some(new_default.to_string())),
                    ..UpdateTeam::default()
                },
            )
            .await
    });
    wait_until_blocked_count(&pool, 1).await;
    assert_eq!(
        lead_subject(&pool, people.org_id, team.id).await,
        people.lead.user_id,
        "neither the lead nor the default move while the Spaces are held"
    );
    assert_eq!(
        stored_lead(&pool, people.org_id, team.id).await,
        people.lead.user_id
    );

    holder.commit().await.unwrap();
    let updated = tokio::time::timeout(Duration::from_secs(10), task)
        .await
        .expect("the lead and default update finished without deadlock")
        .expect("the lead and default update task panicked")
        .unwrap();
    assert_eq!(updated.lead_id, new_lead.user_id);
    assert_eq!(updated.default_space_id, Some(new_default));
    assert_eq!(
        lead_subject(&pool, people.org_id, team.id).await,
        new_lead.user_id
    );
    let flags: Vec<(Uuid, bool)> = sqlx::query_as(
        "SELECT id, is_team_default FROM workspace_spaces \
         WHERE org_id = $1 AND id = ANY($2) ORDER BY id",
    )
    .bind(people.org_id)
    .bind([team_space_id, old_default, new_default])
    .fetch_all(&pool)
    .await
    .unwrap();
    let flag = |id: Uuid| {
        flags
            .iter()
            .find(|(row_id, _)| *row_id == id)
            .map(|(_, f)| *f)
    };
    assert_eq!(
        flag(old_default),
        Some(false),
        "the old default is unlinked"
    );
    assert_eq!(flag(new_default), Some(true), "the new default is linked");
    assert_eq!(
        flag(team_space_id),
        Some(false),
        "the team's own Space lock alone does not relink it"
    );

    db.finish().await;
}
