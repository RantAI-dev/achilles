//! Boot-gap socket tests of the revocation tailer: a member live at tailer start is
//! closed by the owed boot recheck, retries after an unavailable or lost first round,
//! a failed first page read runs no recheck, and a hung check in one room does not
//! delay another room's close. Included by `revocation_pg_tests.rs` as its `boot`
//! module; needs `--features pg-tests` and `TEST_DATABASE_URL`.

use achilles_collab::protocol::ServerFrame;
use achilles_collab::transport::{DocInbound, DocOutbound};

use super::*;
use crate::crdt::socket_doubles::*;

/// The boot gap end to end: a member is live on a document socket, its grant is
/// deleted, and only then does the tailer start. No outbox row is written for this
/// scenario, so no page can close the member: only the owed boot recheck (`All` on
/// the first polls) can, well before the 60 s revalidation interval would.
#[tokio::test]
async fn a_member_live_at_boot_is_closed_by_the_boot_recheck() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let access = Arc::new(BootAccess::new());
    let manager = boot_manager(Arc::clone(&access), CollabConfig::default());
    let net = BootNet::new();
    let (org, asset) = (Uuid::now_v7(), Uuid::now_v7());
    let mut member = net.join(&manager, &access, org, asset).await;
    boot_synced(&mut member).await;

    access.revoke(asset, member.session.user_id);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let tailer = tokio::spawn(run_revocation_tailer(
        pool.clone(),
        Arc::clone(&manager),
        AskedRechecks::default(),
        shutdown_rx,
    ));
    let (code, last) = boot_expect_close(&mut member, 15).await;
    assert_eq!(code, 4403, "the revoked member is closed 4403");
    assert!(
        matches!(last, Some(ServerFrame::Error { .. })),
        "an ERROR frame precedes the close, got {last:?}"
    );
    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(10), tailer).await;
    member.abort();
    db.finish().await;
}

/// Which one-shot access fault the retry tests arm before the tailer starts.
enum FlakyOnce {
    Unavailable,
    Panic,
}

/// A live member whose first boot-recheck access check fails once (unavailable, or a
/// panicking check task losing the round): the member stays, the scope stays owed,
/// and a later poll's recheck closes it — the close is impossible by the 60 s
/// interval within the bound, so it proves the retry.
async fn boot_close_after_flaky_check(flaky: FlakyOnce) {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let access = Arc::new(BootAccess::new());
    let manager = boot_manager(Arc::clone(&access), CollabConfig::default());
    let net = BootNet::new();
    let (org, asset) = (Uuid::now_v7(), Uuid::now_v7());
    let mut member = net.join(&manager, &access, org, asset).await;
    boot_synced(&mut member).await;

    access.revoke(asset, member.session.user_id);
    match flaky {
        FlakyOnce::Unavailable => access.fail_next.store(true, Ordering::SeqCst),
        FlakyOnce::Panic => access.panic_next.store(true, Ordering::SeqCst),
    }
    let calls_before = access.calls.load(Ordering::SeqCst);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let tailer = tokio::spawn(run_revocation_tailer(
        pool.clone(),
        Arc::clone(&manager),
        AskedRechecks::default(),
        shutdown_rx,
    ));
    let (code, last) = boot_expect_close(&mut member, 15).await;
    assert_eq!(code, 4403, "the retry closes the member 4403");
    assert!(
        matches!(last, Some(ServerFrame::Error { .. })),
        "an ERROR frame precedes the close, got {last:?}"
    );
    assert!(
        access.calls.load(Ordering::SeqCst) - calls_before >= 2,
        "the failed check was retried on a later poll"
    );
    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(10), tailer).await;
    member.abort();
    db.finish().await;
}

#[tokio::test]
async fn a_member_whose_first_boot_check_is_unavailable_is_closed_on_retry() {
    boot_close_after_flaky_check(FlakyOnce::Unavailable).await;
}

#[tokio::test]
async fn a_member_whose_first_boot_round_is_lost_is_closed_on_retry() {
    boot_close_after_flaky_check(FlakyOnce::Panic).await;
}

/// A poll whose first page read fails runs no recheck at all — not even the owed boot
/// recheck — and its error keeps the debt with the caller: the live member is not
/// closed by the failed poll.
#[tokio::test]
async fn a_failed_first_page_read_runs_no_recheck() {
    let db = TestDb::new().await;
    let access = Arc::new(BootAccess::new());
    let manager = boot_manager(Arc::clone(&access), CollabConfig::default());
    let net = BootNet::new();
    let (org, asset) = (Uuid::now_v7(), Uuid::now_v7());
    let mut member = net.join(&manager, &access, org, asset).await;
    boot_synced(&mut member).await;
    access.revoke(asset, member.session.user_id);

    let dead = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_millis(200))
        .connect_lazy("postgres://achilles:achilles@127.0.0.1:1/achilles_test")
        .expect("a lazy pool to a dead port");
    let result = poll_once(
        dead,
        Arc::clone(&manager),
        RevocationProgress::boot(100),
        vec![RecheckScope::All],
    )
    .await;
    assert!(result.is_err(), "the dead pool fails the first page read");

    // Bounded window: any frame here (above all a close) means a recheck ran. The
    // 60 s interval cannot fire inside it, so silence is the deterministic outcome.
    let deadline = std::time::Instant::now() + Duration::from_millis(500);
    loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, member.out_rx.recv()).await {
            Ok(Some(DocOutbound::Ping)) => {
                let _ = member.in_tx.send(DocInbound::Pong);
            }
            Ok(Some(frame)) => panic!("a recheck ran on the failed poll: {frame:?}"),
            Ok(None) => panic!("the socket ended during the failed poll"),
            Err(_) => break,
        }
    }
    member.abort();
    db.finish().await;
}

/// Batching: one page carrying a scope whose check hangs and a scope whose member is
/// revoked closes the revoked member while the hung check is still held — the scopes
/// run together, not one after another.
#[tokio::test]
async fn a_hung_check_in_one_room_does_not_delay_another_rooms_close() {
    let db = TestDb::new().await;
    let pool = db.pool.clone();
    let access = Arc::new(BootAccess::new());
    let config = CollabConfig {
        store_timeout: Duration::from_secs(30),
        ..CollabConfig::default()
    };
    let manager = boot_manager(Arc::clone(&access), config);
    let net = BootNet::new();
    let (org_a, asset_a, org_b, asset_b) = (
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
        Uuid::now_v7(),
    );
    let mut member_a = net.join(&manager, &access, org_a, asset_a).await;
    boot_synced(&mut member_a).await;
    let mut member_b = net.join(&manager, &access, org_b, asset_b).await;
    boot_synced(&mut member_b).await;

    // Boot progress before the rows, then A's row first (lower tx_id): a sequential
    // recheck would hang on A's held check before ever reaching B's scope.
    let progress = RevocationProgress::boot(frontier_of(&pool).await);
    let mut plain = pool.acquire().await.unwrap();
    insert_revoked(
        &mut plain,
        org_a,
        revoked_payload(
            org_a,
            "principal",
            "asset",
            asset_a,
            member_a.session.user_id,
        ),
    )
    .await;
    insert_revoked(
        &mut plain,
        org_b,
        revoked_payload(
            org_b,
            "principal",
            "asset",
            asset_b,
            member_b.session.user_id,
        ),
    )
    .await;
    drop(plain);
    access.revoke(asset_b, member_b.session.user_id);
    *access.hold_user.lock().unwrap() = Some(member_a.session.user_id);
    let _ = access.hold_gate.send(false);

    let poll_task = tokio::spawn(poll_once(
        pool.clone(),
        Arc::clone(&manager),
        progress,
        Vec::new(),
    ));
    let (code, last) = boot_expect_close(&mut member_b, 10).await;
    assert_eq!(code, 4403, "B closed while A's check was still held");
    assert!(
        matches!(last, Some(ServerFrame::Error { .. })),
        "an ERROR frame precedes the close, got {last:?}"
    );

    let _ = access.hold_gate.send(true);
    let (_progress, owed) = tokio::time::timeout(Duration::from_secs(10), poll_task)
        .await
        .expect("the poll finishes once the held check answers")
        .expect("the poll task finishes")
        .expect("the poll succeeds");
    assert!(owed.is_empty(), "both scopes finished: {owed:?}");
    if let Ok(DocOutbound::Close { .. }) = member_a.out_rx.try_recv() {
        panic!("A kept its grant and must stay connected");
    }
    member_a.abort();
    member_b.abort();
    db.finish().await;
}
