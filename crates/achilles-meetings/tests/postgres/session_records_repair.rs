//! PostgreSQL tests for previous-version repair and the `20261228090000_meeting_chat_sessions`
//! migration backfill.

use std::path::Path;
use std::str::FromStr;
use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_meetings::{
    CreateMeetingInput, MediaPlane, ReadableSessions, repair_live_sessions_once, run_session_repair,
};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, Row};
use tokio::sync::watch;
use uuid::Uuid;

use crate::pg::{DbGuard, TestDb, finish_all};
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org, make_service};

#[tokio::test]
async fn startup_repair_and_write_admission_heal_previous_server_version_state() {
    let db = TestDb::new().await;
    let org = insert_org(&db.pool, "Org").await;
    let host = insert_member(&db.pool, org, "Host", OrgRole::Member).await;
    let p_adm = insert_member(&db.pool, org, "Admitted", OrgRole::Member).await;
    let p_conn = insert_member(&db.pool, org, "Connected", OrgRole::Member).await;
    let p_pend = insert_member(&db.pool, org, "Pending", OrgRole::Member).await;
    let p_kick = insert_member(&db.pool, org, "Kicked", OrgRole::Member).await;

    let media = FakeMediaPlane::new();
    let svc = make_service(db.pool.clone(), Some(media as Arc<dyn MediaPlane>));
    let host_c = caller(org, host, OrgRole::Member);
    let adm_c = caller(org, p_adm, OrgRole::Member);
    let conn_c = caller(org, p_conn, OrgRole::Member);
    let pend_c = caller(org, p_pend, OrgRole::Member);
    let kick_c = caller(org, p_kick, OrgRole::Member);

    // 1) Old-version live meeting: started, admitted/kicked/lobby without session records.
    let m_old = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Old Server".to_owned(),
                participant_ids: vec![
                    p_adm.to_string(),
                    p_conn.to_string(),
                    p_pend.to_string(),
                    p_kick.to_string(),
                ],
                is_lobby_enabled: true,
            },
        )
        .await
        .unwrap();
    let old_id = m_old.meeting.id;

    sqlx::query(
        "UPDATE meetings \
         SET status = 'live', started_at = now(), empty_since = now(), reap_epoch = reap_epoch + 1 \
         WHERE id = $1",
    )
    .bind(old_id)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE meeting_participants SET admission_state = 'admitted' WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(old_id)
    .bind(p_adm)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE meeting_participants \
         SET admission_state = 'admitted', livekit_sid = 'PA_old', connected_at = now() \
         WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(old_id)
    .bind(p_conn)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE meeting_participants SET admission_state = 'rejected' WHERE meeting_id = $1 AND user_id = $2",
    )
    .bind(old_id)
    .bind(p_kick)
    .execute(&db.pool)
    .await
    .unwrap();

    // 2) New-version live meeting run normally.
    let m_new = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "New Server".to_owned(),
                participant_ids: vec![p_adm.to_string()],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let new_id = m_new.meeting.id;
    svc.join_meeting(&host_c, new_id).await.unwrap();

    let failed = repair_live_sessions_once(&db.pool).await.unwrap();
    assert!(failed.is_empty());

    let old_sn: i32 = sqlx::query_scalar("SELECT session_number FROM meetings WHERE id = $1")
        .bind(old_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(old_sn, 1);
    assert_eq!(
        svc.readable_sessions(&host_c, old_id).await.unwrap(),
        ReadableSessions::All
    );
    assert_eq!(
        svc.readable_sessions(&adm_c, old_id).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    assert_eq!(
        svc.readable_sessions(&conn_c, old_id).await.unwrap(),
        ReadableSessions::Only(vec![1])
    );
    assert_eq!(
        svc.readable_sessions(&pend_c, old_id).await.unwrap(),
        ReadableSessions::Only(vec![])
    );
    assert_eq!(
        svc.readable_sessions(&kick_c, old_id).await.unwrap(),
        ReadableSessions::Only(vec![])
    );

    // Second pass and new-code meeting: nothing changes.
    let failed2 = repair_live_sessions_once(&db.pool).await.unwrap();
    assert!(failed2.is_empty());
    assert_eq!(
        sqlx::query_scalar::<_, i32>("SELECT session_number FROM meetings WHERE id = $1")
            .bind(old_id)
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        sqlx::query_scalar::<_, i32>("SELECT session_number FROM meetings WHERE id = $1")
            .bind(new_id)
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        1
    );

    // 3) An uncounted live meeting touched via `write_admission` counts the session first.
    let m_uncounted = svc
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Uncounted Admit".to_owned(),
                participant_ids: vec![p_pend.to_string()],
                is_lobby_enabled: true,
            },
        )
        .await
        .unwrap();
    let uncounted_id = m_uncounted.meeting.id;

    // Simulate a previous session 1 already recorded, then old server opened session 2.
    svc.join_meeting(&host_c, uncounted_id).await.unwrap();
    svc.end_meeting(&host_c, uncounted_id).await.unwrap();
    sqlx::query(
        "UPDATE meetings \
         SET status = 'live', started_at = now(), empty_since = now(), reap_epoch = reap_epoch + 1 \
         WHERE id = $1",
    )
    .bind(uncounted_id)
    .execute(&db.pool)
    .await
    .unwrap();

    svc.admit_participant(&host_c, uncounted_id, p_pend)
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i32>("SELECT session_number FROM meetings WHERE id = $1")
            .bind(uncounted_id)
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        2
    );
    assert_eq!(
        svc.readable_sessions(&pend_c, uncounted_id).await.unwrap(),
        ReadableSessions::Only(vec![2])
    );

    // `run_session_repair` terminates cleanly after a zero-failure pass.
    let (_tx, rx) = watch::channel(false);
    run_session_repair(db.pool.clone(), rx).await;

    db.finish().await;
}

#[tokio::test]
async fn migration_backfills_live_scheduled_sessions_calls_and_idle_meetings() {
    let url = std::env::var("TEST_DATABASE_URL").expect("TEST_DATABASE_URL must be set");
    let options = PgConnectOptions::from_str(&url).expect("TEST_DATABASE_URL parses");
    let admin = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(options.clone())
        .await
        .expect("connect admin");

    let db_name = format!("achilles_mig_test_{}", Uuid::now_v7().simple());
    let mut guard = DbGuard::new(options.clone());
    guard.track(db_name.clone());

    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE \"{db_name}\"")))
        .execute(&admin)
        .await
        .expect("create migration test database");

    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect_with(options.clone().database(&db_name))
        .await
        .expect("connect migration test database");

    let mig_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
    let mut files: Vec<(String, String)> = std::fs::read_dir(&mig_dir)
        .expect("read migrations")
        .map(|e| e.expect("entry").path())
        .filter_map(|p| {
            let name = p.file_name()?.to_str()?.to_owned();
            if name.len() > 19 && name.ends_with(".sql") {
                let sql = std::fs::read_to_string(&p).expect("read migration sql");
                Some((name, sql))
            } else {
                None
            }
        })
        .collect();
    files.sort();

    let target = "20261228090000_meeting_chat_sessions.sql";
    let target_pos = files
        .iter()
        .position(|(n, _)| n == target)
        .expect("target migration exists");

    for (name, sql) in &files[..target_pos] {
        sqlx::raw_sql(AssertSqlSafe(sql.clone()))
            .execute(&pool)
            .await
            .unwrap_or_else(|e| panic!("pre-migration {name} failed: {e}"));
    }

    // Seed org, users, live scheduled meeting, live call, and idle meeting before applying target.
    let org = Uuid::now_v7();
    let host = Uuid::now_v7();
    let adm_conn = Uuid::now_v7();
    let adm_idle = Uuid::now_v7();
    let rejected = Uuid::now_v7();
    let call_peer = Uuid::now_v7();

    sqlx::query("INSERT INTO organizations (id, name) VALUES ($1, 'MigOrg')")
        .bind(org)
        .execute(&pool)
        .await
        .unwrap();
    for (uid, name) in [
        (host, "Host"),
        (adm_conn, "AdmConn"),
        (adm_idle, "AdmIdle"),
        (rejected, "Rejected"),
        (call_peer, "CallPeer"),
    ] {
        sqlx::query(
            "INSERT INTO users (id, display_name, password_hash, status) VALUES ($1, $2, 'h', 'active')",
        )
        .bind(uid)
        .bind(name)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')",
        )
        .bind(Uuid::now_v7())
        .bind(org)
        .bind(uid)
        .execute(&pool)
        .await
        .unwrap();
    }

    let live_sched_id = Uuid::now_v7();
    let live_call_id = Uuid::now_v7();
    let idle_sched_id = Uuid::now_v7();

    sqlx::query(
        "INSERT INTO meetings (id, org_id, host_org_id, host_user_id, kind, status, title, livekit_room_name, started_at) \
         VALUES ($1, $2, $2, $3, 'scheduled', 'live', 'Live Sched', $4, '2026-12-01T10:00:00Z')",
    )
    .bind(live_sched_id)
    .bind(org)
    .bind(host)
    .bind(format!("m_{live_sched_id}"))
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO meetings (id, org_id, host_org_id, host_user_id, kind, status, title, livekit_room_name, started_at) \
         VALUES ($1, $2, $2, $3, 'call', 'live', 'Live Call', $4, '2026-12-01T10:05:00Z')",
    )
    .bind(live_call_id)
    .bind(org)
    .bind(host)
    .bind(format!("m_{live_call_id}"))
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO meetings (id, org_id, host_org_id, host_user_id, kind, status, title, livekit_room_name) \
         VALUES ($1, $2, $2, $3, 'scheduled', 'idle', 'Idle Sched', $4)",
    )
    .bind(idle_sched_id)
    .bind(org)
    .bind(host)
    .bind(format!("m_{idle_sched_id}"))
    .execute(&pool)
    .await
    .unwrap();

    // Participants for live scheduled meeting: host, adm_conn (connected), adm_idle (not connected), rejected.
    sqlx::query(
        "INSERT INTO meeting_participants (id, meeting_id, participant_org_id, user_id, role, admission_state) \
         VALUES ($1, $2, $3, $4, 'host', 'admitted')",
    )
    .bind(Uuid::now_v7())
    .bind(live_sched_id)
    .bind(org)
    .bind(host)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO meeting_participants (id, meeting_id, participant_org_id, user_id, role, admission_state, livekit_sid, connected_at) \
         VALUES ($1, $2, $3, $4, 'participant', 'admitted', 'PA_c', '2026-12-01T10:01:00Z')",
    )
    .bind(Uuid::now_v7())
    .bind(live_sched_id)
    .bind(org)
    .bind(adm_conn)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO meeting_participants (id, meeting_id, participant_org_id, user_id, role, admission_state) \
         VALUES ($1, $2, $3, $4, 'participant', 'admitted')",
    )
    .bind(Uuid::now_v7())
    .bind(live_sched_id)
    .bind(org)
    .bind(adm_idle)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO meeting_participants (id, meeting_id, participant_org_id, user_id, role, admission_state) \
         VALUES ($1, $2, $3, $4, 'participant', 'rejected')",
    )
    .bind(Uuid::now_v7())
    .bind(live_sched_id)
    .bind(org)
    .bind(rejected)
    .execute(&pool)
    .await
    .unwrap();

    // Participants for live call and idle scheduled meeting.
    sqlx::query(
        "INSERT INTO meeting_participants (id, meeting_id, participant_org_id, user_id, role, admission_state) \
         VALUES ($1, $2, $3, $4, 'participant', 'admitted')",
    )
    .bind(Uuid::now_v7())
    .bind(live_call_id)
    .bind(org)
    .bind(call_peer)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO meeting_participants (id, meeting_id, participant_org_id, user_id, role, admission_state) \
         VALUES ($1, $2, $3, $4, 'participant', 'admitted')",
    )
    .bind(Uuid::now_v7())
    .bind(idle_sched_id)
    .bind(org)
    .bind(adm_idle)
    .execute(&pool)
    .await
    .unwrap();

    // Apply target migration.
    sqlx::raw_sql(AssertSqlSafe(files[target_pos].1.clone()))
        .execute(&pool)
        .await
        .expect("target migration succeeds");

    let live_sched_sn: i32 =
        sqlx::query_scalar("SELECT session_number FROM meetings WHERE id = $1")
            .bind(live_sched_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    let live_call_sn: i32 = sqlx::query_scalar("SELECT session_number FROM meetings WHERE id = $1")
        .bind(live_call_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    let idle_sched_sn: i32 =
        sqlx::query_scalar("SELECT session_number FROM meetings WHERE id = $1")
            .bind(idle_sched_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(live_sched_sn, 1);
    assert_eq!(live_call_sn, 1);
    assert_eq!(idle_sched_sn, 0);

    // Records exist only for admitted people of the live scheduled meeting.
    let rows = sqlx::query(
        "SELECT meeting_id, user_id, session_number, \
                to_char(joined_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS joined_at \
         FROM meeting_participant_sessions \
         ORDER BY user_id ASC",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 3);
    for row in &rows {
        let mid: Uuid = row.try_get("meeting_id").unwrap();
        let uid: Uuid = row.try_get("user_id").unwrap();
        let sn: i32 = row.try_get("session_number").unwrap();
        let joined_at: Option<String> = row.try_get("joined_at").unwrap();
        assert_eq!(mid, live_sched_id);
        assert_eq!(sn, 1);
        if uid == adm_conn {
            assert_eq!(joined_at.as_deref(), Some("2026-12-01T10:01:00Z"));
        } else {
            assert!(uid == host || uid == adm_idle);
            assert!(joined_at.is_none());
        }
    }

    pool.close().await;
    finish_all(&mut guard, &admin).await;
    admin.close().await;
}
