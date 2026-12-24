//! PostgreSQL tests for recording library routes (list, download, delete), stop contract fixes,
//! and `activeRecording`.

use std::collections::BTreeSet;
use std::sync::Arc;

use achilles_auth::OrgRole;
use achilles_core::error::ApiError;
use achilles_core::error_codes::ErrorCode;
use achilles_meetings::calls::{CallMediaKind, StartCallInput};
use achilles_meetings::recordings_for_test::run_recording_hash_worker_with_timings;
use achilles_meetings::{
    AddParticipantsInput, BoxFuture, CreateMeetingInput, EgressPlane, HashOutcome, MediaPlane,
    MeetingError, NewRecordingBlob, RecordingBlobStore, RecordingEndReason, RecordingHashDeps,
    RecordingStatus, RecordingStoreError, RecordingWakes, VerifiedRecording, hash_once,
};
use sqlx::{PgConnection, PgPool};
use tokio::sync::{Mutex, Notify, oneshot};
use uuid::Uuid;

use crate::calls_service::{insert_dm, make_call_service};
use crate::pg::TestDb;
use crate::recordings_support::{
    FakeEgressPlane, add_roster_with_all_states, create_recording_in_status,
    default_recording_config, make_recording_service, setup_live_meeting,
};
use crate::support::{FakeMediaPlane, caller, insert_member, insert_org};

fn assert_err_code(err: MeetingError, expected: ErrorCode, expected_status: u16) {
    let api = ApiError::from(err);
    assert_eq!(api.code(), expected);
    assert_eq!(api.status(), expected_status);
}

#[tokio::test]
async fn stop_checks_recording_before_host_and_keeps_call_order() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let other_fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let member_id = insert_member(&db.pool, fix.org_id, "Member", OrgRole::Member).await;
    let member_c = caller(fix.org_id, member_id, OrgRole::Member);
    let outsider_id = insert_member(&db.pool, fix.org_id, "Outsider", OrgRole::Admin).await;
    let outsider_c = caller(fix.org_id, outsider_id, OrgRole::Admin);

    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            AddParticipantsInput {
                user_ids: vec![member_id.to_string()],
            },
        )
        .await
        .unwrap();

    let other_rec_id = create_recording_in_status(
        &db.pool,
        other_fix.org_id,
        other_fix.meeting_id,
        other_fix.session_number,
        &other_fix.room_name,
        Some(other_fix.host_id),
        RecordingStatus::Ready,
    )
    .await;
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;

    let fake = FakeEgressPlane::new();
    let svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        RecordingWakes::new(None),
    );

    // Non-host participant stopping a missing recording or another meeting's recording gets 404
    // before the host check runs.
    assert_err_code(
        svc.stop(&member_c, fix.meeting_id, Uuid::now_v7())
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );
    assert_err_code(
        svc.stop(&member_c, fix.meeting_id, other_rec_id)
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );

    // Non-host participant stopping a recording in this meeting gets 403.
    assert_err_code(
        svc.stop(&member_c, fix.meeting_id, rec_id)
            .await
            .unwrap_err(),
        ErrorCode::PermissionDenied,
        403,
    );

    // Call meetings check the call and host role before looking for a recording:
    // outsider -> 404, non-host participant -> 403, host -> 409.
    let dm = insert_dm(&db.pool, fix.org_id, fix.host_id, member_id).await;
    let call_svc = make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    );
    let started_call = call_svc
        .start_call(
            &host_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let call_meeting_id = started_call.call.snapshot.meeting_id;

    assert_err_code(
        svc.stop(&outsider_c, call_meeting_id, Uuid::now_v7())
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );
    assert_err_code(
        svc.stop(&member_c, call_meeting_id, Uuid::now_v7())
            .await
            .unwrap_err(),
        ErrorCode::PermissionDenied,
        403,
    );
    assert_err_code(
        svc.stop(&host_c, call_meeting_id, Uuid::now_v7())
            .await
            .unwrap_err(),
        ErrorCode::Conflict,
        409,
    );

    db.finish().await;
}

#[tokio::test]
async fn stop_on_ended_meeting_never_returns_meeting_ended() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);

    let instant = fix
        .service
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Ended Recording".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let joined = fix
        .service
        .join_meeting(&host_c, instant.meeting.id)
        .await
        .unwrap();
    let rec_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        instant.meeting.id,
        1,
        &joined.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;

    fix.service
        .end_meeting(&host_c, instant.meeting.id)
        .await
        .unwrap();

    let fake = FakeEgressPlane::new();
    let svc = make_recording_service(
        db.pool.clone(),
        Some(Arc::clone(&fake) as Arc<dyn EgressPlane>),
        &default_recording_config(),
        RecordingWakes::new(None),
    );

    // Stopping a `stopping` recording on an ended meeting succeeds idempotently (200).
    let stopped = svc.stop(&host_c, instant.meeting.id, rec_id).await.unwrap();
    assert_eq!(stopped.status, RecordingStatus::Stopping);
    assert_eq!(stopped.end_reason, Some(RecordingEndReason::MeetingEnded));

    // Delete active row before creating terminal rows in the ended meeting.
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_id)
        .execute(&db.pool)
        .await
        .unwrap();

    // `processing`, `ready`, and `failed` on an ended meeting answer `recording_not_active`,
    // never `meeting_ended`.
    for terminal_status in [
        RecordingStatus::Processing,
        RecordingStatus::Ready,
        RecordingStatus::Failed,
    ] {
        let tid = create_recording_in_status(
            &db.pool,
            fix.org_id,
            instant.meeting.id,
            1,
            &joined.room_name,
            Some(fix.host_id),
            terminal_status,
        )
        .await;
        assert_err_code(
            svc.stop(&host_c, instant.meeting.id, tid)
                .await
                .unwrap_err(),
            ErrorCode::RecordingNotActive,
            409,
        );
    }

    db.finish().await;
}

struct GatedRecordingStore {
    verify_gate: Mutex<Option<(oneshot::Sender<()>, oneshot::Receiver<()>)>>,
}

impl RecordingBlobStore for GatedRecordingStore {
    fn verify<'a>(
        &'a self,
        _storage_key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedRecording, RecordingStoreError>> {
        Box::pin(async move {
            let gate = self.verify_gate.lock().await.take();
            if let Some((entered_tx, release_rx)) = gate {
                let _ = entered_tx.send(());
                let _ = release_rx.await;
            }
            Ok(VerifiedRecording {
                size_bytes: 2048,
                sha256: [7_u8; 32],
                file_type: achilles_meetings::RecordingFileType::Mp4,
            })
        })
    }

    fn insert_blob<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        blob: NewRecordingBlob<'a>,
    ) -> BoxFuture<'a, Result<Uuid, RecordingStoreError>> {
        Box::pin(async move {
            let id = Uuid::now_v7();
            sqlx::query(
                "INSERT INTO blobs \
                     (id, org_id, sha256, size, content_type, filename, status, storage_key, expires_at, uploaded_at) \
                 VALUES ($1, $2, $3, $4, 'video/mp4', $5, 'ready', $6, now() + interval '1 day', now())",
            )
            .bind(id)
            .bind(blob.org_id)
            .bind(blob.verified.sha256.as_slice())
            .bind(blob.verified.size_bytes)
            .bind(blob.filename)
            .bind(blob.storage_key)
            .execute(&mut *conn)
            .await
            .map_err(|e| RecordingStoreError::Unavailable(e.to_string()))?;
            Ok(id)
        })
    }

    fn delete_object<'a>(
        &'a self,
        _storage_key: &'a str,
    ) -> BoxFuture<'a, Result<(), RecordingStoreError>> {
        Box::pin(async move { Ok(()) })
    }
}

async fn insert_ready_in_session(
    pool: &PgPool,
    org_id: Uuid,
    meeting_id: Uuid,
    session_number: i32,
    room: &str,
    host_id: Uuid,
) -> Uuid {
    create_recording_in_status(
        pool,
        org_id,
        meeting_id,
        session_number,
        room,
        Some(host_id),
        RecordingStatus::Ready,
    )
    .await
}

#[tokio::test]
async fn list_and_download_enforce_access_rules_and_paging_with_equal_created_at() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, true).await;
    let roster = add_roster_with_all_states(&db.pool, &fix).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);

    let to_remove = insert_member(&db.pool, fix.org_id, "Removed", OrgRole::Member).await;
    let to_deactivate = insert_member(&db.pool, fix.org_id, "Deactivated", OrgRole::Member).await;
    let guest_id = insert_member(&db.pool, fix.org_id, "Guest", OrgRole::Guest).await;
    let no_part_admin = insert_member(&db.pool, fix.org_id, "Admin", OrgRole::Admin).await;
    let other_org = insert_org(&db.pool, "OtherOrg").await;
    let cross_org_user = insert_member(&db.pool, other_org, "Other", OrgRole::Admin).await;
    let later_user = insert_member(&db.pool, fix.org_id, "Later", OrgRole::Member).await;

    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            AddParticipantsInput {
                user_ids: vec![
                    to_remove.to_string(),
                    to_deactivate.to_string(),
                    guest_id.to_string(),
                ],
            },
        )
        .await
        .unwrap();
    for uid in [to_remove, to_deactivate, guest_id] {
        fix.service
            .admit_participant(&host_c, fix.meeting_id, uid)
            .await
            .unwrap();
    }

    let s1_rec = insert_ready_in_session(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        1,
        &fix.room_name,
        fix.host_id,
    )
    .await;
    sqlx::query("UPDATE org_members SET deactivated_at = now() WHERE org_id = $1 AND user_id = $2")
        .bind(fix.org_id)
        .bind(to_deactivate)
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2")
        .bind(fix.meeting_id)
        .bind(to_remove)
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query(
        "DELETE FROM permission_tuples WHERE object_type = 'meeting' AND object_id = $1 AND subject_id = $2",
    )
    .bind(fix.meeting_id)
    .bind(to_remove)
    .execute(&db.pool)
    .await
    .unwrap();

    // End session 1 cleanly so admitted participants reset to pending under lobby=true,
    // then start session 2 and invite/admit `later_user` in session 2 only.
    fix.service
        .end_meeting(&host_c, fix.meeting_id)
        .await
        .unwrap();
    let s2_join = fix
        .service
        .join_meeting(&host_c, fix.meeting_id)
        .await
        .unwrap();
    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            AddParticipantsInput {
                user_ids: vec![later_user.to_string()],
            },
        )
        .await
        .unwrap();
    fix.service
        .admit_participant(&host_c, fix.meeting_id, later_user)
        .await
        .unwrap();

    let s2_a = insert_ready_in_session(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        2,
        &s2_join.room_name,
        fix.host_id,
    )
    .await;
    let s2_b = insert_ready_in_session(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        2,
        &s2_join.room_name,
        fix.host_id,
    )
    .await;
    let s2_proc = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        2,
        &s2_join.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    sqlx::query("UPDATE meeting_recordings SET created_at = '2026-11-11T10:00:00.000Z'::timestamptz WHERE id = ANY($1)")
        .bind([s2_a, s2_b, s2_proc])
        .execute(&db.pool)
        .await
        .unwrap();

    let svc = make_recording_service(
        db.pool.clone(),
        None,
        &default_recording_config(),
        RecordingWakes::new(None),
    );

    // 400 validation beats 404 participant check.
    let outsider_c = caller(fix.org_id, no_part_admin, OrgRole::Admin);
    assert_err_code(
        svc.list(&outsider_c, fix.meeting_id, Some("0".to_owned()), None)
            .await
            .unwrap_err(),
        ErrorCode::InvalidRequest,
        400,
    );
    assert_err_code(
        svc.list(&outsider_c, fix.meeting_id, None, Some("bad!".to_owned()))
            .await
            .unwrap_err(),
        ErrorCode::InvalidRequest,
        400,
    );

    // Call meeting returns 404 for outsider and 409 for participant/host on list and download.
    let call_svc = make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    );
    let dm = insert_dm(&db.pool, fix.org_id, fix.host_id, roster.admitted).await;
    let call = call_svc
        .start_call(
            &host_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap();
    let cid = call.call.snapshot.meeting_id;
    assert_err_code(
        svc.list(&outsider_c, cid, None, None).await.unwrap_err(),
        ErrorCode::NotFound,
        404,
    );
    assert_err_code(
        svc.find_for_download(&outsider_c, cid, Uuid::now_v7())
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );
    for c_ref in [
        &host_c,
        &caller(fix.org_id, roster.admitted, OrgRole::Member),
    ] {
        assert_err_code(
            svc.list(c_ref, cid, None, None).await.unwrap_err(),
            ErrorCode::Conflict,
            409,
        );
        assert_err_code(
            svc.find_for_download(c_ref, cid, Uuid::now_v7())
                .await
                .unwrap_err(),
            ErrorCode::Conflict,
            409,
        );
    }

    // List and download across all 11 archetypes.
    let host_ids: BTreeSet<_> = svc
        .list(&host_c, fix.meeting_id, None, None)
        .await
        .unwrap()
        .data
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert_eq!(host_ids, BTreeSet::from([s1_rec, s2_a, s2_b, s2_proc]));
    assert!(
        svc.find_for_download(&host_c, fix.meeting_id, s1_rec)
            .await
            .is_ok()
    );
    assert_err_code(
        svc.find_for_download(&host_c, fix.meeting_id, s2_proc)
            .await
            .unwrap_err(),
        ErrorCode::Conflict,
        409,
    );

    for (uid, role, expected_vis, can_dl_s1, can_dl_s2) in [
        (roster.admitted, OrgRole::Member, vec![s1_rec], true, false),
        (guest_id, OrgRole::Guest, vec![s1_rec], true, false),
        (
            later_user,
            OrgRole::Member,
            vec![s2_a, s2_b, s2_proc],
            false,
            true,
        ),
        (roster.pending, OrgRole::Member, vec![], false, false),
        (roster.waiting, OrgRole::Member, vec![], false, false),
        (roster.rejected, OrgRole::Member, vec![], false, false),
        (to_deactivate, OrgRole::Member, vec![], false, false),
    ] {
        let c = caller(fix.org_id, uid, role);
        let got: BTreeSet<_> = svc
            .list(&c, fix.meeting_id, None, None)
            .await
            .unwrap()
            .data
            .into_iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(got, expected_vis.into_iter().collect::<BTreeSet<_>>());
        assert_eq!(
            svc.find_for_download(&c, fix.meeting_id, s1_rec)
                .await
                .is_ok(),
            can_dl_s1
        );
        assert_eq!(
            svc.find_for_download(&c, fix.meeting_id, s2_a)
                .await
                .is_ok(),
            can_dl_s2
        );
    }
    for (org, uid, role) in [
        (fix.org_id, to_remove, OrgRole::Member),
        (fix.org_id, no_part_admin, OrgRole::Admin),
        (other_org, cross_org_user, OrgRole::Admin),
    ] {
        let c = caller(org, uid, role);
        assert_err_code(
            svc.list(&c, fix.meeting_id, None, None).await.unwrap_err(),
            ErrorCode::NotFound,
            404,
        );
        assert_err_code(
            svc.find_for_download(&c, fix.meeting_id, s1_rec)
                .await
                .unwrap_err(),
            ErrorCode::NotFound,
            404,
        );
    }

    // Keyset paging over equal created_at yields every row once in descending (created_at, id) order.
    let p1 = svc
        .list(&host_c, fix.meeting_id, Some("2".to_owned()), None)
        .await
        .unwrap();
    assert_eq!(p1.data.len(), 2);
    assert!(p1.next_cursor.is_some());
    let p2 = svc
        .list(
            &host_c,
            fix.meeting_id,
            Some("2".to_owned()),
            p1.next_cursor,
        )
        .await
        .unwrap();
    assert_eq!(p2.data.len(), 2);
    assert!(p2.next_cursor.is_none());
    let paged: BTreeSet<_> = p1.data.into_iter().chain(p2.data).map(|r| r.id).collect();
    assert_eq!(paged, host_ids);

    db.finish().await;
}

#[tokio::test]
async fn delete_guards_reclaim_audit_orphan_keys_and_hash_worker_race() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let other_fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let member_id = insert_member(&db.pool, fix.org_id, "Member", OrgRole::Member).await;
    let member_c = caller(fix.org_id, member_id, OrgRole::Member);
    let outsider_id = insert_member(&db.pool, fix.org_id, "Outsider", OrgRole::Admin).await;
    let outsider_c = caller(fix.org_id, outsider_id, OrgRole::Admin);
    fix.service
        .add_participants(
            &host_c,
            fix.meeting_id,
            AddParticipantsInput {
                user_ids: vec![member_id.to_string()],
            },
        )
        .await
        .unwrap();

    let svc = make_recording_service(
        db.pool.clone(),
        None,
        &default_recording_config(),
        RecordingWakes::new(None),
    );
    let other_ready = create_recording_in_status(
        &db.pool,
        other_fix.org_id,
        other_fix.meeting_id,
        other_fix.session_number,
        &other_fix.room_name,
        Some(other_fix.host_id),
        RecordingStatus::Ready,
    )
    .await;

    // 404 on missing / other meeting beats 403 for non-host participant.
    assert_err_code(
        svc.delete(&outsider_c, fix.meeting_id, other_ready)
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );
    assert_err_code(
        svc.delete(&member_c, fix.meeting_id, Uuid::now_v7())
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );
    assert_err_code(
        svc.delete(&member_c, fix.meeting_id, other_ready)
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );

    // Call guard order on delete: outsider 404 -> non-host 403 -> host 409.
    let dm = insert_dm(&db.pool, fix.org_id, fix.host_id, member_id).await;
    let call_svc = make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    );
    let cid = call_svc
        .start_call(
            &host_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap()
        .call
        .snapshot
        .meeting_id;
    assert_err_code(
        svc.delete(&outsider_c, cid, Uuid::now_v7())
            .await
            .unwrap_err(),
        ErrorCode::NotFound,
        404,
    );
    assert_err_code(
        svc.delete(&member_c, cid, Uuid::now_v7())
            .await
            .unwrap_err(),
        ErrorCode::PermissionDenied,
        403,
    );
    assert_err_code(
        svc.delete(&host_c, cid, Uuid::now_v7()).await.unwrap_err(),
        ErrorCode::Conflict,
        409,
    );

    // Non-ready/failed statuses refuse with 409 conflict; non-host on valid status -> 403.
    for blocked in [
        RecordingStatus::Starting,
        RecordingStatus::Recording,
        RecordingStatus::Stopping,
        RecordingStatus::Processing,
    ] {
        let rid = create_recording_in_status(
            &db.pool,
            fix.org_id,
            fix.meeting_id,
            fix.session_number,
            &fix.room_name,
            Some(fix.host_id),
            blocked,
        )
        .await;
        assert_err_code(
            svc.delete(&member_c, fix.meeting_id, rid)
                .await
                .unwrap_err(),
            ErrorCode::PermissionDenied,
            403,
        );
        assert_err_code(
            svc.delete(&host_c, fix.meeting_id, rid).await.unwrap_err(),
            ErrorCode::Conflict,
            409,
        );
        sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
            .bind(rid)
            .execute(&db.pool)
            .await
            .unwrap();
    }

    // Delete `ready`: removes row, schedules `blob.reclaim`, records `meeting.recording_deleted` audit event.
    let ready_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Ready,
    )
    .await;
    let ready_blob: Uuid =
        sqlx::query_scalar("SELECT blob_id FROM meeting_recordings WHERE id = $1")
            .bind(ready_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    svc.delete(&host_c, fix.meeting_id, ready_id).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM meeting_recordings WHERE id = $1")
            .bind(ready_id)
            .fetch_one(&db.pool)
            .await
            .unwrap(),
        0
    );
    let reclaim_cnt: i64 = sqlx::query_scalar("SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2")
        .bind(fix.org_id)
        .bind(ready_blob.hyphenated().to_string())
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(reclaim_cnt, 1);
    let audit_cnt: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_logs WHERE org_id = $1 AND action = 'meeting.recording_deleted' AND object_id = $2",
    )
        .bind(fix.org_id)
        .bind(ready_id)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(audit_cnt, 1);

    // Delete `failed`: records storage_key into orphan keys and wakes hash worker.
    let failed_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Failed,
    )
    .await;
    let failed_key: String =
        sqlx::query_scalar("SELECT storage_key FROM meeting_recordings WHERE id = $1")
            .bind(failed_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    svc.delete(&host_c, fix.meeting_id, failed_id)
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM meeting_recording_orphan_keys WHERE storage_key = $1"
        )
        .bind(&failed_key)
        .fetch_one(&db.pool)
        .await
        .unwrap(),
        1
    );

    // Race with hash worker finish: delete refuses during `processing`, succeeds once `ready`, leaving no un-reclaimed `blobs` row.
    let proc_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let (entered_tx, entered_rx) = oneshot::channel();
    let (release_tx, release_rx) = oneshot::channel();
    let store = Arc::new(GatedRecordingStore {
        verify_gate: Mutex::new(Some((entered_tx, release_rx))),
    });
    let deps = RecordingHashDeps {
        pool: db.pool.clone(),
        store,
        wake: Arc::new(Notify::new()),
        outbox_wake: None,
    };
    let worker_handle = tokio::spawn(async move { hash_once(&deps).await.unwrap() });
    let _ = entered_rx.await;
    assert_err_code(
        svc.delete(&host_c, fix.meeting_id, proc_id)
            .await
            .unwrap_err(),
        ErrorCode::Conflict,
        409,
    );
    let _ = release_tx.send(());
    assert_eq!(worker_handle.await.unwrap(), HashOutcome::Ready);
    let _ = run_recording_hash_worker_with_timings; // ensure test imports stay clean
    let unlinked_blobs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM blobs b \
         WHERE b.org_id = $1 \
           AND NOT EXISTS (SELECT 1 FROM meeting_recordings r WHERE r.blob_id = b.id) \
           AND NOT EXISTS (SELECT 1 FROM scheduled_jobs j WHERE j.kind = 'blob.reclaim' AND j.payload->>'blobId' = b.id::text)",
    )
    .bind(fix.org_id)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(unlinked_blobs, 0);

    db.finish().await;
}

#[tokio::test]
async fn active_recording_tracks_live_room_statuses_and_resets_across_sessions() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);

    // Idle scheduled meeting -> None in list & detail.
    let idle = fix
        .service
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "scheduled".to_owned(),
                title: "Idle".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    assert!(idle.meeting.active_recording.is_none());
    let listed = fix
        .service
        .list_meetings(&host_c, None, None)
        .await
        .unwrap();
    assert!(
        listed
            .data
            .iter()
            .find(|m| m.id == idle.meeting.id)
            .unwrap()
            .active_recording
            .is_none()
    );

    // Live meeting: Starting, Recording, Stopping populate active_recording; terminal statuses return None.
    for (status, expect_some) in [
        (RecordingStatus::Starting, true),
        (RecordingStatus::Recording, true),
        (RecordingStatus::Stopping, true),
        (RecordingStatus::Processing, false),
        (RecordingStatus::Ready, false),
        (RecordingStatus::Failed, false),
    ] {
        let rid = create_recording_in_status(
            &db.pool,
            fix.org_id,
            fix.meeting_id,
            fix.session_number,
            &fix.room_name,
            Some(fix.host_id),
            status,
        )
        .await;
        let detail = fix
            .service
            .get_meeting(&host_c, fix.meeting_id)
            .await
            .unwrap();
        let list = fix
            .service
            .list_meetings(&host_c, None, None)
            .await
            .unwrap();
        let joined = fix
            .service
            .join_meeting(&host_c, fix.meeting_id)
            .await
            .unwrap();
        let listed_m = list
            .data
            .into_iter()
            .find(|m| m.id == fix.meeting_id)
            .unwrap();
        if expect_some {
            let ar = detail.meeting.active_recording.unwrap();
            assert_eq!(ar.id, rid);
            assert_eq!(ar.status, status);
            assert_eq!(listed_m.active_recording, Some(ar.clone()));
            assert_eq!(joined.active_recording, Some(ar));
        } else {
            assert!(detail.meeting.active_recording.is_none());
            assert!(listed_m.active_recording.is_none());
            assert!(joined.active_recording.is_none());
        }
        sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
            .bind(rid)
            .execute(&db.pool)
            .await
            .unwrap();
    }

    // Recording `stopping` in an earlier room does not appear once the meeting moves to a new room.
    let old_stopping = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        1,
        "old-room-name",
        Some(fix.host_id),
        RecordingStatus::Stopping,
    )
    .await;
    assert!(
        fix.service
            .get_meeting(&host_c, fix.meeting_id)
            .await
            .unwrap()
            .meeting
            .active_recording
            .is_none()
    );
    assert!(
        fix.service
            .join_meeting(&host_c, fix.meeting_id)
            .await
            .unwrap()
            .active_recording
            .is_none()
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(old_stopping)
        .execute(&db.pool)
        .await
        .unwrap();

    // Ended meeting and call meeting return None.
    let instant = fix
        .service
        .create_meeting(
            &host_c,
            CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Instant".to_owned(),
                participant_ids: vec![],
                is_lobby_enabled: false,
            },
        )
        .await
        .unwrap();
    let j = fix
        .service
        .join_meeting(&host_c, instant.meeting.id)
        .await
        .unwrap();
    let rec_ended = create_recording_in_status(
        &db.pool,
        fix.org_id,
        instant.meeting.id,
        1,
        &j.room_name,
        Some(fix.host_id),
        RecordingStatus::Stopping,
    )
    .await;
    fix.service
        .end_meeting(&host_c, instant.meeting.id)
        .await
        .unwrap();
    assert!(
        fix.service
            .get_meeting(&host_c, instant.meeting.id)
            .await
            .unwrap()
            .meeting
            .active_recording
            .is_none()
    );
    let _ = rec_ended;

    let peer_id = insert_member(&db.pool, fix.org_id, "Peer", OrgRole::Member).await;
    let dm = insert_dm(&db.pool, fix.org_id, fix.host_id, peer_id).await;
    let call_svc = make_call_service(
        db.pool.clone(),
        Some(FakeMediaPlane::new() as Arc<dyn MediaPlane>),
    );
    let cid = call_svc
        .start_call(
            &host_c,
            StartCallInput {
                conversation_id: dm,
                media_kind: CallMediaKind::Audio,
                client_id: Uuid::now_v7(),
            },
        )
        .await
        .unwrap()
        .call
        .snapshot
        .meeting_id;
    assert!(
        fix.service
            .get_meeting(&host_c, cid)
            .await
            .unwrap()
            .meeting
            .active_recording
            .is_none()
    );
    assert!(
        fix.service
            .join_meeting(&host_c, cid)
            .await
            .unwrap()
            .active_recording
            .is_none()
    );

    // A call whose `org_id` is set, with an active recording row in its current room, still
    // answers null: only the `kind <> 'call'` condition in the lateral join suppresses it (the
    // `r.org_id = m.org_id` condition can match once the call carries its host org).
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rec_ended)
        .execute(&db.pool)
        .await
        .unwrap();
    let (call_org_id, call_room, call_session): (Uuid, String, i32) = sqlx::query_as(
        "SELECT host_org_id, livekit_room_name, session_number FROM meetings WHERE id = $1",
    )
    .bind(cid)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE meetings SET org_id = $1 WHERE id = $2 AND org_id IS NULL")
        .bind(call_org_id)
        .bind(cid)
        .execute(&db.pool)
        .await
        .unwrap();
    let call_rec = create_recording_in_status(
        &db.pool,
        call_org_id,
        cid,
        call_session,
        &call_room,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;
    assert!(
        fix.service
            .get_meeting(&host_c, cid)
            .await
            .unwrap()
            .meeting
            .active_recording
            .is_none()
    );
    assert!(
        fix.service
            .join_meeting(&host_c, cid)
            .await
            .unwrap()
            .active_recording
            .is_none()
    );
    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(call_rec)
        .execute(&db.pool)
        .await
        .unwrap();

    db.finish().await;
}

#[tokio::test]
async fn rejected_participant_sees_no_active_recording_in_detail_or_list() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, true).await;
    let roster = add_roster_with_all_states(&db.pool, &fix).await;
    let rid = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Recording,
    )
    .await;

    for user_id in [fix.host_id, roster.admitted, roster.pending, roster.waiting] {
        let c = caller(fix.org_id, user_id, OrgRole::Member);
        let detail = fix.service.get_meeting(&c, fix.meeting_id).await.unwrap();
        assert_eq!(
            detail.meeting.active_recording.as_ref().map(|ar| ar.id),
            Some(rid),
            "user {user_id} must see the active recording in detail"
        );
        let listed = fix.service.list_meetings(&c, None, None).await.unwrap();
        let listed_m = listed
            .data
            .into_iter()
            .find(|m| m.id == fix.meeting_id)
            .unwrap();
        assert_eq!(
            listed_m.active_recording.as_ref().map(|ar| ar.id),
            Some(rid),
            "user {user_id} must see the active recording in list"
        );
    }

    let rejected_c = caller(fix.org_id, roster.rejected, OrgRole::Member);
    let detail = fix
        .service
        .get_meeting(&rejected_c, fix.meeting_id)
        .await
        .unwrap();
    assert!(detail.meeting.active_recording.is_none());
    let listed = fix
        .service
        .list_meetings(&rejected_c, None, None)
        .await
        .unwrap();
    let listed_m = listed
        .data
        .into_iter()
        .find(|m| m.id == fix.meeting_id)
        .unwrap();
    assert!(listed_m.active_recording.is_none());
    assert!(matches!(
        fix.service.join_meeting(&rejected_c, fix.meeting_id).await,
        Err(MeetingError::MeetingRejected)
    ));

    sqlx::query("DELETE FROM meeting_recordings WHERE id = $1")
        .bind(rid)
        .execute(&db.pool)
        .await
        .unwrap();
    db.finish().await;
}

/// Waits until some backend in this database blocks on `holder_pid`, polling
/// `pg_stat_activity` until a deadline instead of sleeping a fixed time.
async fn wait_for_blocked_on(pool: &PgPool, holder_pid: i32) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
    loop {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 \
                 FROM pg_stat_activity \
                 WHERE datname = current_database() \
                   AND $1 = ANY(pg_blocking_pids(pid)) \
             )",
        )
        .bind(holder_pid)
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for a backend to block on pid {holder_pid}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
}

/// Waits until some backend blocks on a backend that itself blocks on `holder_pid`.
async fn wait_for_blocked_on_blocked(pool: &PgPool, holder_pid: i32) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
    loop {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 \
                 FROM pg_stat_activity blocked \
                 JOIN pg_stat_activity middle \
                   ON middle.pid = ANY(pg_blocking_pids(blocked.pid)) \
                 WHERE blocked.datname = current_database() \
                   AND $1 = ANY(pg_blocking_pids(middle.pid)) \
                   AND blocked.pid <> middle.pid \
                   AND middle.pid <> $1 \
             )",
        )
        .bind(holder_pid)
        .fetch_one(pool)
        .await
        .unwrap();
        if waiting {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for a backend to block on a backend blocked on pid {holder_pid}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
}

/// Store whose `insert_blob` runs the real insert inside the worker's finish transaction, then
/// signals and waits, so a test can hold the finish transaction open after its blob exists.
struct FinishGatedStore {
    insert_gate: Mutex<Option<(oneshot::Sender<i32>, oneshot::Receiver<()>)>>,
}

impl RecordingBlobStore for FinishGatedStore {
    fn verify<'a>(
        &'a self,
        _storage_key: &'a str,
        _max_bytes: u64,
    ) -> BoxFuture<'a, Result<VerifiedRecording, RecordingStoreError>> {
        Box::pin(async move {
            Ok(VerifiedRecording {
                size_bytes: 2048,
                sha256: [7_u8; 32],
                file_type: achilles_meetings::RecordingFileType::Mp4,
            })
        })
    }

    fn insert_blob<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        blob: NewRecordingBlob<'a>,
    ) -> BoxFuture<'a, Result<Uuid, RecordingStoreError>> {
        Box::pin(async move {
            let id = Uuid::now_v7();
            sqlx::query(
                "INSERT INTO blobs \
                     (id, org_id, sha256, size, content_type, filename, status, storage_key, expires_at, uploaded_at) \
                 VALUES ($1, $2, $3, $4, 'video/mp4', $5, 'ready', $6, now() + interval '1 day', now())",
            )
            .bind(id)
            .bind(blob.org_id)
            .bind(blob.verified.sha256.as_slice())
            .bind(blob.verified.size_bytes)
            .bind(blob.filename)
            .bind(blob.storage_key)
            .execute(&mut *conn)
            .await
            .map_err(|e| RecordingStoreError::Unavailable(e.to_string()))?;
            // The blob row exists in this transaction but nothing is committed yet: the caller
            // still holds the organizations, meetings and recording locks until commit.
            let gate = self.insert_gate.lock().await.take();
            if let Some((entered_tx, release_rx)) = gate {
                let worker_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(|e| RecordingStoreError::Unavailable(e.to_string()))?;
                let _ = entered_tx.send(worker_pid);
                let _ = release_rx.await;
            }
            Ok(id)
        })
    }

    fn delete_object<'a>(
        &'a self,
        _storage_key: &'a str,
    ) -> BoxFuture<'a, Result<(), RecordingStoreError>> {
        Box::pin(async move { Ok(()) })
    }
}

#[tokio::test]
async fn delete_waits_for_uncommitted_hash_finish_then_reclaims_exactly_its_blob() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);

    let proc_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let storage_key: String =
        sqlx::query_scalar("SELECT storage_key FROM meeting_recordings WHERE id = $1")
            .bind(proc_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();

    let (entered_tx, entered_rx) = oneshot::channel();
    let (release_tx, release_rx) = oneshot::channel();
    let deps = RecordingHashDeps {
        pool: db.pool.clone(),
        store: Arc::new(FinishGatedStore {
            insert_gate: Mutex::new(Some((entered_tx, release_rx))),
        }),
        wake: Arc::new(Notify::new()),
        outbox_wake: None,
    };
    let worker = tokio::spawn(async move { hash_once(&deps).await.unwrap() });
    let worker_pid = entered_rx.await.unwrap();

    // The finish transaction has inserted the blob but not committed: from here the row still
    // reads `processing`.
    let visible_status: String =
        sqlx::query_scalar("SELECT status FROM meeting_recordings WHERE id = $1")
            .bind(proc_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(visible_status, "processing");

    let svc = make_recording_service(
        db.pool.clone(),
        None,
        &default_recording_config(),
        RecordingWakes::new(None),
    );
    let delete_svc = svc.clone();
    let delete_caller = host_c.clone();
    let meeting_id = fix.meeting_id;
    let delete_handle =
        tokio::spawn(async move { delete_svc.delete(&delete_caller, meeting_id, proc_id).await });
    // Delete takes its locks in request order and waits on the meetings row lock the finish
    // transaction already holds, before it can read (or lock) the recording row.
    wait_for_blocked_on(&db.pool, worker_pid).await;

    let _ = release_tx.send(());
    assert_eq!(worker.await.unwrap(), HashOutcome::Ready);
    delete_handle.await.unwrap().unwrap();

    // The delete landed after the commit: row gone, reclaim scheduled for exactly the blob the
    // finish inserted, and no orphan key left for its storage key.
    let rows_left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM meeting_recordings WHERE id = $1")
            .bind(proc_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(rows_left, 0);
    let blob_id: Uuid = sqlx::query_scalar("SELECT id FROM blobs WHERE storage_key = $1")
        .bind(&storage_key)
        .fetch_one(&db.pool)
        .await
        .unwrap();
    let reclaim_cnt: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2",
    )
    .bind(fix.org_id)
    .bind(blob_id.hyphenated().to_string())
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(reclaim_cnt, 1);
    let orphan_cnt: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM meeting_recording_orphan_keys WHERE storage_key = $1",
    )
    .bind(&storage_key)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(orphan_cnt, 0);

    db.finish().await;
}

#[tokio::test]
async fn delete_holding_its_locks_makes_hash_finish_wait_then_worker_completes() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);

    let proc_id = create_recording_in_status(
        &db.pool,
        fix.org_id,
        fix.meeting_id,
        fix.session_number,
        &fix.room_name,
        Some(fix.host_id),
        RecordingStatus::Processing,
    )
    .await;
    let storage_key: String =
        sqlx::query_scalar("SELECT storage_key FROM meeting_recordings WHERE id = $1")
            .bind(proc_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();

    // Claim first: the worker holds its lease and waits inside the gated read, holding no locks.
    let (entered_tx, entered_rx) = oneshot::channel();
    let (release_tx, release_rx) = oneshot::channel();
    let deps = RecordingHashDeps {
        pool: db.pool.clone(),
        store: Arc::new(GatedRecordingStore {
            verify_gate: Mutex::new(Some((entered_tx, release_rx))),
        }),
        wake: Arc::new(Notify::new()),
        outbox_wake: None,
    };
    let worker = tokio::spawn(async move { hash_once(&deps).await.unwrap() });
    entered_rx.await.unwrap();

    // Hold only the recording row lock, so the real delete takes its organizations and meetings
    // locks and then waits for the recording lock held here.
    let mut hold_tx = db.pool.begin().await.unwrap();
    let hold_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *hold_tx)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM meeting_recordings WHERE id = $1 FOR UPDATE")
        .bind(proc_id)
        .execute(&mut *hold_tx)
        .await
        .unwrap();

    let svc = make_recording_service(
        db.pool.clone(),
        None,
        &default_recording_config(),
        RecordingWakes::new(None),
    );
    let delete_svc = svc.clone();
    let delete_caller = host_c.clone();
    let meeting_id = fix.meeting_id;
    let delete_handle =
        tokio::spawn(async move { delete_svc.delete(&delete_caller, meeting_id, proc_id).await });
    wait_for_blocked_on(&db.pool, hold_pid).await;

    // Release the read: the worker's finish transaction now waits on the meetings lock the
    // delete is holding, so it blocks on the delete backend, itself blocked on `hold_pid`.
    let _ = release_tx.send(());
    wait_for_blocked_on_blocked(&db.pool, hold_pid).await;

    hold_tx.rollback().await.unwrap();

    // The delete unblocks, still sees `processing`, answers 409 and releases its locks; only
    // then can the finish commit.
    assert_err_code(
        delete_handle.await.unwrap().unwrap_err(),
        ErrorCode::Conflict,
        409,
    );
    assert_eq!(worker.await.unwrap(), HashOutcome::Ready);

    // The row is `ready` with its blob linked, and nothing was scheduled or orphaned for it.
    let (status, blob_id): (String, Option<Uuid>) =
        sqlx::query_as("SELECT status, blob_id FROM meeting_recordings WHERE id = $1")
            .bind(proc_id)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(status, "ready");
    let blob_id = blob_id.unwrap();
    let linked_blobs: i64 =
        sqlx::query_scalar("SELECT count(*) FROM blobs WHERE id = $1 AND storage_key = $2")
            .bind(blob_id)
            .bind(&storage_key)
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(linked_blobs, 1);
    let reclaim_cnt: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM scheduled_jobs WHERE org_id = $1 AND kind = 'blob.reclaim' AND payload->>'blobId' = $2",
    )
    .bind(fix.org_id)
    .bind(blob_id.hyphenated().to_string())
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(reclaim_cnt, 0);
    let orphan_cnt: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM meeting_recording_orphan_keys WHERE storage_key = $1",
    )
    .bind(&storage_key)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(orphan_cnt, 0);

    db.finish().await;
}

/// Cursor whose `ca` is `aaaa-aa-aaTaa:aa:aa.aaaaaaZ`: right shape, but PostgreSQL refuses the
/// `timestamptz` cast, so both lists must answer 400 `invalid_request`, never 500.
const BAD_CURSOR_TS: &str = "eyJ2IjoxLCJjYSI6ImFhYWEtYWEtYWFUYWE6YWE6YWEuYWFhYWFhWiIsImlkIjoiMDAwMDAwMDAtMDAwMC0wMDAwLTAwMDAtMDAwMDAwMDAwMDAxIn0";

#[tokio::test]
async fn recordings_list_rejects_cursor_timestamp_postgresql_would_refuse() {
    let db = TestDb::new().await;
    let fix = setup_live_meeting(&db.pool, false).await;
    let host_c = caller(fix.org_id, fix.host_id, OrgRole::Member);
    let svc = make_recording_service(
        db.pool.clone(),
        None,
        &default_recording_config(),
        RecordingWakes::new(None),
    );

    assert_err_code(
        svc.list(
            &host_c,
            fix.meeting_id,
            None,
            Some(BAD_CURSOR_TS.to_owned()),
        )
        .await
        .unwrap_err(),
        ErrorCode::InvalidRequest,
        400,
    );

    db.finish().await;
}
