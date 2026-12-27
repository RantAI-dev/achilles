//! `complete_multipart`: what it accepts, that asking again is safe, and its race with abort.

use achilles_blobs::{CompletedPart, MultipartState, VerifyStep, run_multipart_verifier};
use tokio::sync::watch;

use super::multipart::send_part;
use super::multipart_stage::*;
use super::orphan_keys::wait_for_lock_waiters;
use super::*;

/// A part of 8 MiB and a tail.
const TWO_PARTS: usize = 8 * 1024 * 1024 + 100;

fn is_conflict<T: std::fmt::Debug>(result: Result<T, BlobError>) {
    assert!(matches!(result, Err(BlobError::Conflict)), "{result:?}");
}

#[tokio::test]
async fn complete_answers_conflict_when_a_part_is_missing_or_differs() {
    let s = Stage::new().await;
    let sent = s.send(unknown_bytes(TWO_PARTS)).await;
    let ask = async |parts: Vec<CompletedPart>| {
        s.service.complete_multipart(&s.me, sent.id, &parts).await
    };

    // The list itself is wrong: short, out of order, or an ETag S3 never gives.
    let mut bad_etag = sent.parts.clone();
    bad_etag[1].etag = "not-hex".to_owned();
    let swapped = vec![sent.parts[1].clone(), sent.parts[0].clone()];
    for parts in [sent.parts[..1].to_vec(), swapped, bad_etag] {
        let result = ask(parts).await;
        assert!(matches!(result, Err(BlobError::Invalid(_))), "{result:?}");
    }

    // The list is well formed and S3 holds something else.
    let mut other_etag = sent.parts.clone();
    other_etag[1].etag = "\"00000000000000000000000000000000\"".to_owned();
    is_conflict(ask(other_etag).await);
    s.store
        .abort_multipart(&sent.key, &sent.upload_id)
        .await
        .unwrap();
    // The upload is gone from S3 while its row is still open.
    is_conflict(ask(sent.parts.clone()).await);

    let (state, status, _) = s.states(sent.id).await;
    assert_eq!((state.as_str(), status.as_str()), ("open", "pending"));
    let stored: i64 = sqlx::query_scalar("SELECT count(*) FROM blob_multipart_parts")
        .fetch_one(s.pool())
        .await
        .unwrap();
    assert_eq!(stored, 0);

    // A part never sent is missing from the listing.
    let other = s.send(unknown_bytes(TWO_PARTS)).await;
    s.store
        .abort_multipart(&other.key, &other.upload_id)
        .await
        .unwrap();
    let fresh = s
        .store
        .create_multipart(&other.key, "video/mp4", "attachment")
        .await
        .unwrap();
    sqlx::query("UPDATE blob_multipart_uploads SET upload_id = $2 WHERE blob_id = $1")
        .bind(other.id)
        .bind(&fresh)
        .execute(s.pool())
        .await
        .unwrap();
    is_conflict(s.complete(&other).await);
    s.f.finish().await;
}

#[tokio::test]
async fn complete_is_safe_to_repeat_in_every_state() {
    let s = Stage::new().await;
    let sent = s.completed(unknown_bytes(100)).await;
    assert_eq!(s.complete(&sent).await.unwrap(), MultipartState::Completing);

    let (entered, release) = TrickStore::hold(&s.store.read);
    let worker = {
        let service = s.service.clone();
        tokio::spawn(async move { service.verify_next_upload(LIMITS).await.unwrap() })
    };
    entered.notified().await;
    assert_eq!(s.complete(&sent).await.unwrap(), MultipartState::Verifying);
    release.notify_one();
    assert_eq!(worker.await.unwrap(), Some(VerifyStep::Ready));
    assert_eq!(s.complete(&sent).await.unwrap(), MultipartState::Ready);
    assert_eq!(s.messages().await.len(), 1);

    let stranger = caller(s.org, s.f.create_user(s.org, "member").await, false);
    let result = s
        .service
        .complete_multipart(&stranger, sent.id, &sent.parts)
        .await;
    assert!(matches!(result, Err(BlobError::NotFound)), "{result:?}");

    let aborted = s.send(unknown_bytes(100)).await;
    s.service.abort_multipart(&s.me, aborted.id).await.unwrap();
    is_conflict(s.complete(&aborted).await);

    let expired = s.send(unknown_bytes(100)).await;
    s.run(
        "WITH b AS (UPDATE blobs SET expires_at = now() - interval '1 minute' WHERE id = $1) \
         UPDATE blob_multipart_uploads SET expires_at = now() - interval '1 minute' \
         WHERE blob_id = $1",
        expired.id,
    )
    .await;
    is_conflict(s.complete(&expired).await);

    let failed = s.completed(unknown_bytes(100)).await;
    s.store
        .abort_multipart(&failed.key, &failed.upload_id)
        .await
        .unwrap();
    let step = s.verify_gone(failed.id).await;
    assert!(matches!(step, Some(VerifyStep::Failed(_))), "{step:?}");
    is_conflict(s.complete(&failed).await);
    s.f.finish().await;
}

/// Both requests read the upload as `open`, then queue on its row. Whichever gets it first wins,
/// and the other must see that under its own lock.
#[tokio::test]
async fn abort_races_complete_and_one_wins() {
    let s = Stage::new().await;
    for abort_first in [true, false] {
        let sent = s.send(unknown_bytes(100)).await;
        let mut holder = s.pool().begin().await.unwrap();
        sqlx::query("SELECT 1 FROM blob_multipart_uploads WHERE blob_id = $1 FOR UPDATE")
            .bind(sent.id)
            .execute(&mut *holder)
            .await
            .unwrap();
        let complete = {
            let (service, me, id, parts) =
                (s.service.clone(), s.me.clone(), sent.id, sent.parts.clone());
            async move { service.complete_multipart(&me, id, &parts).await }
        };
        let abort = {
            let (service, me, id) = (s.service.clone(), s.me.clone(), sent.id);
            async move { service.abort_multipart(&me, id).await }
        };
        let (completing, aborting) = if abort_first {
            let aborting = tokio::spawn(abort);
            wait_for_lock_waiters(s.pool(), "transactionid", 1).await;
            let completing = tokio::spawn(complete);
            wait_for_lock_waiters(s.pool(), "%", 2).await;
            (completing, aborting)
        } else {
            let completing = tokio::spawn(complete);
            wait_for_lock_waiters(s.pool(), "transactionid", 1).await;
            let aborting = tokio::spawn(abort);
            wait_for_lock_waiters(s.pool(), "%", 2).await;
            (completing, aborting)
        };
        holder.rollback().await.unwrap();
        let completed = completing.await.unwrap();
        let aborted = aborting.await.unwrap();
        let (state, status, _) = s.states(sent.id).await;
        if abort_first {
            aborted.unwrap();
            is_conflict(completed);
            assert_eq!((state.as_str(), status.as_str()), ("aborted", "failed"));
        } else {
            assert_eq!(completed.unwrap().state, MultipartState::Completing);
            is_conflict(aborted);
            assert_eq!((state.as_str(), status.as_str()), ("completing", "pending"));
            assert_eq!(s.verify().await, Some(VerifyStep::Ready));
        }
    }
    s.f.finish().await;
}

/// S3 holds a part under the ETag the client names, and it is not as long as that part must be.
#[tokio::test]
async fn complete_refuses_a_stored_part_of_the_wrong_size() {
    let s = Stage::new().await;
    let sent = s.send(unknown_bytes(100)).await;
    let short = send_part(&s.config, &sent.key, &sent.upload_id, 1, &unknown_bytes(99)).await;

    is_conflict(s.service.complete_multipart(&s.me, sent.id, &[short]).await);
    let (state, status, _) = s.states(sent.id).await;
    assert_eq!((state.as_str(), status.as_str()), ("open", "pending"));
    s.f.finish().await;
}

#[tokio::test]
async fn a_complete_is_judged_by_what_its_commit_did() {
    for lands in [true, false] {
        // What the next commit does: `true` commits and loses the answer, `false` rolls back.
        let next: Arc<Mutex<Option<bool>>> = Arc::default();
        let armed = next.clone();
        let s = Stage::build(None, |service| {
            service.with_commit_seam_for_test(Arc::new(move |tx| {
                let armed = armed.lock().unwrap().take();
                Box::pin(async move {
                    match armed {
                        None => tx.commit().await,
                        Some(true) => {
                            tx.commit().await?;
                            Err(sqlx::Error::PoolClosed)
                        }
                        Some(false) => {
                            tx.rollback().await?;
                            Err(sqlx::Error::PoolClosed)
                        }
                    }
                })
            }))
        })
        .await;
        let (stop, shutdown) = watch::channel(false);
        let running = tokio::spawn(run_multipart_verifier(s.service.clone(), shutdown));
        let sent = s.send(unknown_bytes(100)).await;
        // Lets both workers find nothing and go to sleep, so only a wake brings one back soon.
        tokio::time::sleep(Duration::from_secs(1)).await;
        let stored = async || -> i64 {
            sqlx::query_scalar("SELECT count(*) FROM blob_multipart_parts WHERE blob_id = $1")
                .bind(sent.id)
                .fetch_one(s.pool())
                .await
                .unwrap()
        };

        *next.lock().unwrap() = Some(lands);
        let answer = s.complete(&sent).await;

        if lands {
            assert_eq!(answer.unwrap(), MultipartState::Completing);
            assert_eq!(stored().await, 1);
            let ready = async {
                while s.states(sent.id).await.0 != "ready" {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            };
            tokio::time::timeout(Duration::from_secs(10), ready)
                .await
                .expect("woken long before the 30 s timer");
        } else {
            assert!(answer.is_err(), "{answer:?}");
            assert_eq!(s.states(sent.id).await.0, "open");
            assert_eq!(stored().await, 0);
        }
        stop.send(true).unwrap();
        running.await.unwrap();
        s.f.finish().await;
    }
}
