//! Idempotent team creation against PostgreSQL: replay, mismatch, concurrency,
//! lost commit, scoping, hard delete, demotion and key-burning rules.

use std::sync::Arc;

use achilles_contacts::Caller;
use achilles_contacts::ContactsError;
use achilles_contacts::teams::{CreateTeam, TeamService};
use achilles_core::idempotency::IdempotencyHeader;
use sqlx::PgPool;
use tokio::sync::Barrier;
use uuid::Uuid;

use super::pg::TestDb;
use super::{member, setup_people, team_svc};

fn key_header(key: &str) -> IdempotencyHeader<'_> {
    IdempotencyHeader::Present(key)
}

fn input(handle: &str, lead: &Caller, members: &[&Caller]) -> CreateTeam {
    CreateTeam {
        handle: handle.to_owned(),
        name: format!("Team {handle}"),
        description: String::new(),
        lead_id: lead.user_id.to_string(),
        member_ids: members.iter().map(|m| m.user_id.to_string()).collect(),
        auto_space: false,
    }
}

async fn count(pool: &PgPool, sql: &'static str, org_id: Uuid) -> i64 {
    sqlx::query_scalar(sql)
        .bind(org_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn replay_after_commit_returns_first_team_without_duplicates() {
    let db = TestDb::new().await;
    let p = setup_people(&db.pool).await;
    let svc = team_svc(&db.pool);

    let first = svc
        .create_with_key(
            &p.owner,
            input("core", &p.lead, &[&p.member_a, &p.member_b]),
            key_header("team-1"),
        )
        .await
        .unwrap();

    // Reversed members with the lead repeated in the list replay the first team.
    let replayed = svc
        .create_with_key(
            &p.owner,
            input("core", &p.lead, &[&p.member_b, &p.lead, &p.member_a]),
            key_header("team-1"),
        )
        .await
        .unwrap();
    assert_eq!(replayed.id, first.id);

    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM teams WHERE org_id = $1",
            p.org_id
        )
        .await,
        1
    );
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM team_members WHERE org_id = $1",
            p.org_id
        )
        .await,
        3
    );
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM permission_tuples WHERE org_id = $1",
            p.org_id
        )
        .await,
        4
    );
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'team.created'",
            p.org_id
        )
        .await,
        1
    );

    db.finish().await;
}

#[tokio::test]
async fn mismatched_body_with_same_key_conflicts_and_keeps_original() {
    let db = TestDb::new().await;
    let p = setup_people(&db.pool).await;
    let svc = team_svc(&db.pool);

    let first = svc
        .create_with_key(&p.owner, input("alpha", &p.lead, &[]), key_header("team-2"))
        .await
        .unwrap();
    let mut different = input("alpha", &p.lead, &[]);
    different.name = "Renamed".to_owned();
    let err = svc
        .create_with_key(&p.owner, different, key_header("team-2"))
        .await
        .unwrap_err();
    assert!(matches!(err, ContactsError::Conflict(_)), "{err:?}");
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM teams WHERE org_id = $1",
            p.org_id
        )
        .await,
        1
    );
    let stored: (String,) = sqlx::query_as("SELECT name FROM teams WHERE id = $1")
        .bind(first.id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(stored.0, "Team alpha");

    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_same_key_same_body_all_replay_one_team() {
    let db = TestDb::new().await;
    let p = setup_people(&db.pool).await;
    let svc = team_svc(&db.pool);
    let barrier = Arc::new(Barrier::new(4));

    let mut handles = Vec::new();
    for _ in 0..4 {
        let svc = svc.clone();
        let owner = p.owner.clone();
        let lead = p.lead.clone();
        let member_a = p.member_a.clone();
        let barrier = barrier.clone();
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            svc.create_with_key(
                &owner,
                input("race", &lead, &[&member_a]),
                key_header("team-race"),
            )
            .await
        }));
    }
    let mut ids = Vec::new();
    for handle in handles {
        ids.push(handle.await.unwrap().unwrap().id);
    }
    assert!(ids.iter().all(|id| *id == ids[0]));
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM teams WHERE org_id = $1",
            p.org_id
        )
        .await,
        1
    );
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM team_members WHERE org_id = $1",
            p.org_id
        )
        .await,
        2
    );

    db.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_same_key_different_body_one_wins_rest_conflict() {
    let db = TestDb::new().await;
    let p = setup_people(&db.pool).await;
    let svc = team_svc(&db.pool);
    let barrier = Arc::new(Barrier::new(4));

    let mut handles = Vec::new();
    for idx in 0..4 {
        let svc = svc.clone();
        let owner = p.owner.clone();
        let lead = p.lead.clone();
        let barrier = barrier.clone();
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            svc.create_with_key(
                &owner,
                input(&format!("race{idx}"), &lead, &[]),
                key_header("team-race2"),
            )
            .await
        }));
    }
    let mut oks = 0;
    let mut conflicts = 0;
    for handle in handles {
        match handle.await.unwrap() {
            Ok(_) => oks += 1,
            Err(ContactsError::Conflict(_)) => conflicts += 1,
            Err(other) => panic!("unexpected outcome: {other:?}"),
        }
    }
    assert_eq!(oks, 1);
    assert_eq!(conflicts, 3);
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM teams WHERE org_id = $1",
            p.org_id
        )
        .await,
        1
    );

    db.finish().await;
}

#[tokio::test]
async fn lost_commit_reply_retry_returns_the_committed_team() {
    let db = TestDb::new().await;
    let p = setup_people(&db.pool).await;
    let svc = team_svc(&db.pool);
    let losing: TeamService = svc.clone().with_commit_seam_for_test(Arc::new(move |tx| {
        Box::pin(async move {
            tx.commit().await?;
            Err(sqlx::Error::Io(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "reply lost",
            )))
        })
    }));

    let err = losing
        .create_with_key(&p.owner, input("lost", &p.lead, &[]), key_header("team-3"))
        .await
        .unwrap_err();
    assert!(matches!(err, ContactsError::CommitUnknown(_)), "{err:?}");

    let retried = svc
        .create_with_key(&p.owner, input("lost", &p.lead, &[]), key_header("team-3"))
        .await
        .unwrap();
    assert_eq!(
        count(
            &db.pool,
            "SELECT count(*) FROM teams WHERE org_id = $1",
            p.org_id
        )
        .await,
        1
    );
    let stored_id: Uuid = sqlx::query_scalar("SELECT id FROM teams WHERE org_id = $1")
        .bind(p.org_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(retried.id, stored_id);

    db.finish().await;
}

#[tokio::test]
async fn handle_conflict_and_ineligible_lead_do_not_burn_the_key() {
    let db = TestDb::new().await;
    let p = setup_people(&db.pool).await;
    let svc = team_svc(&db.pool);

    svc.create(&p.owner, input("taken", &p.lead, &[]))
        .await
        .unwrap();
    let clash = svc
        .create_with_key(&p.owner, input("taken", &p.lead, &[]), key_header("team-4"))
        .await
        .unwrap_err();
    assert!(matches!(clash, ContactsError::Conflict(_)), "{clash:?}");
    svc.create_with_key(&p.owner, input("free", &p.lead, &[]), key_header("team-4"))
        .await
        .unwrap();

    let ineligible = svc
        .create_with_key(
            &p.owner,
            input("guestlead", &p.guest, &[]),
            key_header("team-5"),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(ineligible, ContactsError::Invalid(_)),
        "{ineligible:?}"
    );
    svc.create_with_key(
        &p.owner,
        input("guestlead", &p.lead, &[]),
        key_header("team-5"),
    )
    .await
    .unwrap();

    db.finish().await;
}

#[tokio::test]
async fn replay_after_lead_deactivated_still_succeeds() {
    let db = TestDb::new().await;
    let p = setup_people(&db.pool).await;
    let svc = team_svc(&db.pool);

    let first = svc
        .create_with_key(
            &p.owner,
            input("stable", &p.lead, &[]),
            key_header("team-6"),
        )
        .await
        .unwrap();
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(p.org_id)
        .bind(p.lead.user_id)
        .execute(&db.pool)
        .await
        .unwrap();

    let replay = svc
        .create_with_key(
            &p.owner,
            input("stable", &p.lead, &[]),
            key_header("team-6"),
        )
        .await
        .unwrap();
    assert_eq!(replay.id, first.id);

    db.finish().await;
}

#[tokio::test]
async fn replay_after_hard_delete_is_404_and_mismatch_is_409() {
    let db = TestDb::new().await;
    let p = setup_people(&db.pool).await;
    let svc = team_svc(&db.pool);

    let first = svc
        .create_with_key(
            &p.owner,
            input("doomed", &p.lead, &[]),
            key_header("team-7"),
        )
        .await
        .unwrap();
    sqlx::query("DELETE FROM teams WHERE id = $1")
        .bind(first.id)
        .execute(&db.pool)
        .await
        .unwrap();

    let same = svc
        .create_with_key(
            &p.owner,
            input("doomed", &p.lead, &[]),
            key_header("team-7"),
        )
        .await
        .unwrap_err();
    assert!(matches!(same, ContactsError::NotFound), "{same:?}");
    let mut different = input("doomed", &p.lead, &[]);
    different.description = "changed".to_owned();
    let diff = svc
        .create_with_key(&p.owner, different, key_header("team-7"))
        .await
        .unwrap_err();
    assert!(matches!(diff, ContactsError::Conflict(_)), "{diff:?}");

    db.finish().await;
}

#[tokio::test]
async fn replay_after_admin_demoted_is_denied() {
    let db = TestDb::new().await;
    let p = setup_people(&db.pool).await;
    let svc = team_svc(&db.pool);

    svc.create_with_key(
        &p.admin,
        input("admins", &p.lead, &[]),
        key_header("team-8"),
    )
    .await
    .unwrap();

    // The caller struct still says admin; the database demoted them, so the
    // in-transaction recheck refuses the replay.
    sqlx::query("UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2")
        .bind(p.org_id)
        .bind(p.admin.user_id)
        .execute(&db.pool)
        .await
        .unwrap();
    let demoted = svc
        .create_with_key(
            &p.admin,
            input("admins", &p.lead, &[]),
            key_header("team-8"),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(demoted, ContactsError::Unauthenticated),
        "{demoted:?}"
    );

    // A plain member caller is refused as permission denied before any key work.
    let member_err = svc
        .create_with_key(&p.lead, input("admins", &p.lead, &[]), key_header("team-8"))
        .await
        .unwrap_err();
    assert!(
        matches!(member_err, ContactsError::PermissionDenied),
        "{member_err:?}"
    );

    db.finish().await;
}

#[tokio::test]
async fn invalid_keys_are_400_and_guest_or_member_still_get_403_first() {
    let db = TestDb::new().await;
    let p = setup_people(&db.pool).await;
    let svc = team_svc(&db.pool);

    for bad in ["", "sys.foo", "has space", &"a".repeat(129)] {
        let err = svc
            .create_with_key(
                &p.owner,
                input("keyed", &p.lead, &[]),
                IdempotencyHeader::Present(bad),
            )
            .await
            .unwrap_err();
        match err {
            ContactsError::Invalid(errors) => {
                assert!(
                    errors
                        .iter()
                        .any(|e| e.field == "Idempotency-Key" && e.code == "invalid"),
                    "{errors:?}"
                );
            }
            other => panic!("expected Invalid for {bad:?}, got {other:?}"),
        }
    }
    let malformed = svc
        .create_with_key(
            &p.owner,
            input("keyed", &p.lead, &[]),
            IdempotencyHeader::Malformed,
        )
        .await
        .unwrap_err();
    assert!(matches!(malformed, ContactsError::Invalid(_)));

    for caller in [&p.guest, &p.lead] {
        let err = svc
            .create_with_key(caller, input("keyed", &p.lead, &[]), key_header("sys.bad"))
            .await
            .unwrap_err();
        assert!(matches!(err, ContactsError::PermissionDenied), "{err:?}");
    }

    svc.create_with_key(
        &p.owner,
        input("keyed", &p.lead, &[]),
        key_header("good-key"),
    )
    .await
    .unwrap();

    db.finish().await;
}

#[tokio::test]
async fn pure_and_eligibility_errors_return_together_in_one_400() {
    let db = TestDb::new().await;
    let p = setup_people(&db.pool).await;
    let svc = team_svc(&db.pool);

    let mut bad = input("Bad Handle!", &p.guest, &[]);
    bad.member_ids = vec![Uuid::now_v7().to_string(), "not-a-uuid".to_owned()];
    let err = svc
        .create_with_key(&p.owner, bad, key_header("sys.bad"))
        .await
        .unwrap_err();
    match err {
        ContactsError::Invalid(errors) => {
            let fields: Vec<&str> = errors.iter().map(|e| e.field.as_str()).collect();
            assert!(fields.contains(&"/handle"), "{fields:?}");
            assert!(fields.contains(&"/leadId"), "{fields:?}");
            assert!(fields.contains(&"/memberIds/0"), "{fields:?}");
            assert!(fields.contains(&"/memberIds/1"), "{fields:?}");
            assert!(fields.contains(&"Idempotency-Key"), "{fields:?}");
        }
        other => panic!("expected Invalid, got {other:?}"),
    }

    db.finish().await;
}

#[tokio::test]
async fn same_key_other_actor_or_org_is_independent_and_expired_key_reuses() {
    let db = TestDb::new().await;
    let p = setup_people(&db.pool).await;
    let svc = team_svc(&db.pool);

    let mine = svc
        .create_with_key(
            &p.owner,
            input("scoped", &p.lead, &[]),
            key_header("shared"),
        )
        .await
        .unwrap();
    let theirs = svc
        .create_with_key(
            &p.admin,
            input("scoped-admin", &p.lead, &[]),
            key_header("shared"),
        )
        .await
        .unwrap();
    assert_ne!(mine.id, theirs.id);

    let other_org = Uuid::now_v7();
    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'Other Org')")
        .bind(other_org)
        .execute(&db.pool)
        .await
        .unwrap();
    let other_owner = member(&db.pool, other_org, "owner").await;
    let other_lead = member(&db.pool, other_org, "member").await;
    let foreign = svc
        .create_with_key(
            &other_owner,
            input("scoped", &other_lead, &[]),
            key_header("shared"),
        )
        .await
        .unwrap();
    assert_ne!(foreign.id, mine.id);

    sqlx::query(
        "UPDATE idempotency_keys SET expires_at = now() - interval '1 minute' \
         WHERE org_id = $1 AND actor_id = $2 AND request_key = 'shared'",
    )
    .bind(p.org_id)
    .bind(p.owner.user_id)
    .execute(&db.pool)
    .await
    .unwrap();
    let renewed = svc
        .create_with_key(
            &p.owner,
            input("scoped-2", &p.lead, &[]),
            key_header("shared"),
        )
        .await
        .unwrap();
    assert_ne!(renewed.id, mine.id);

    db.finish().await;
}
