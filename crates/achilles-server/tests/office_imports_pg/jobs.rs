//! What happens to a queued job: its asset, or nothing, and its source gone either way.

use std::sync::atomic::Ordering;
use std::time::Duration;

use achilles_office::OfficeError;
use achilles_server::office::{ImportLoop, run_import_loop};
use achilles_workspace::storage::prune_expired_committed;
use axum::http::StatusCode;
use serde_json::{Value, json};
use tokio::sync::watch;
use uuid::Uuid;

use super::support::{LIMIT, World, XLSX, error_code, import_service, send};

const HEADS: &str = "SELECT count(*) FROM crdt_heads WHERE asset_id = $1";

#[tokio::test]
async fn a_finished_import_makes_the_sheet_and_gives_up_its_source() {
    let world = World::new().await;
    let space = world.space("Office budget", "company").await;
    let (job, source) = world.queued(&world.owner, Some(space)).await;
    let run = world.imports.clone().run_next().await.unwrap().unwrap();
    assert_eq!(run.status.as_str(), "succeeded", "{run:?}");

    let view = world.job(&world.owner, job).await;
    assert_eq!(
        view["dropped"],
        json!([{ "feature": "charts", "count": 3 }])
    );
    let asset: Uuid = view["resultAssetId"].as_str().unwrap().parse().unwrap();
    let uri = format!("/v1/workspace/assets/{asset}");
    let (status, sheet) = world.request(&world.owner, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{sheet}");
    assert_eq!(sheet["kind"], "sheet");
    assert_eq!(sheet["title"], "Office budget");
    assert_eq!(sheet["space"]["id"], json!(space));
    assert_eq!(world.count(HEADS, asset).await, 1);
    assert_eq!(
        world
            .count(
                "SELECT count(*) FROM crdt_snapshots WHERE asset_id = $1",
                asset
            )
            .await,
        1
    );
    assert!(!world.reserved(source).await);
    assert!(world.reclaim_scheduled(source).await);
    // The file is in memory once: the importer reads the bytes the child was given.
    let given = world.child.input_at.load(Ordering::SeqCst);
    assert_ne!(given, 0);
    assert_eq!(world.child.source_at.load(Ordering::SeqCst), given);
    assert!(world.imports.clone().run_next().await.is_none());
    world.finish().await;
}

/// Queues a job of `budi` into `space`, holds its child, applies `change` and releases it.
async fn run_while(world: &World, job_space: Option<Uuid>, change: &str) -> (Value, Uuid) {
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    if let Some(space) = job_space {
        world.space_role(space, &budi, "member").await;
    }
    let (job, source) = world.queued(&budi, job_space).await;
    world.child.hold();
    let running = tokio::spawn(world.imports.clone().run_next());
    world.child.started().await;
    let changed = match change {
        "leaves the space" => {
            let uri = format!(
                "/v1/workspace/spaces/{}/members/{}",
                job_space.unwrap(),
                budi.id
            );
            world.request(&world.owner, "DELETE", &uri, None).await.0
        }
        "is deactivated" => {
            let uri = format!("/v1/admin/users/{}/deactivate", budi.id);
            world.request(&world.owner, "POST", &uri, None).await.0
        }
        _ => {
            sqlx::query("UPDATE org_members SET role = 'guest' WHERE user_id = $1")
                .bind(budi.id)
                .execute(&world.pool)
                .await
                .unwrap();
            StatusCode::OK
        }
    };
    assert!(changed.is_success(), "{change}: {changed}");
    world.child.release(1);
    running.await.unwrap().unwrap().unwrap();
    let view: (String, Option<String>) =
        sqlx::query_as("SELECT status, error_code FROM office_import_jobs WHERE id = $1")
            .bind(job)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    (json!({ "status": view.0, "code": view.1 }), source)
}

#[tokio::test]
async fn a_right_taken_away_while_the_job_runs_leaves_no_asset() {
    let world = World::new().await;
    let space = world.space("Board", "private").await;
    let (ended, source) = run_while(&world, Some(space), "leaves the space").await;
    assert_eq!(ended, json!({ "status": "failed", "code": "not_found" }));
    world.assert_nothing_left(source).await;
    world.finish().await;
}

#[tokio::test]
async fn a_person_deactivated_while_the_job_runs_gets_no_asset() {
    let world = World::new().await;
    let (ended, source) = run_while(&world, None, "is deactivated").await;
    assert_eq!(
        ended,
        json!({ "status": "failed", "code": "permission_denied" })
    );
    world.assert_nothing_left(source).await;
    world.finish().await;
}

#[tokio::test]
async fn a_person_made_a_guest_while_the_job_runs_gets_no_asset() {
    let world = World::new().await;
    let (ended, source) = run_while(&world, None, "becomes a guest").await;
    assert_eq!(
        ended,
        json!({ "status": "failed", "code": "permission_denied" })
    );
    world.assert_nothing_left(source).await;
    world.finish().await;
}

#[tokio::test]
async fn cancel_while_it_runs_ends_the_child_and_leaves_nothing() {
    let world = World::new().await;
    let (job, source) = world.queued(&world.owner, None).await;
    world.child.hold();
    let running = tokio::spawn(world.imports.clone().run_next());
    world.child.started().await;
    let (status, cancelled) = world.cancel(&world.owner, job).await;
    assert_eq!(status, StatusCode::OK, "{cancelled}");
    assert_eq!(cancelled["status"], "cancelled");
    // The child is never released: the run ends because its caller drops it.
    let run = tokio::time::timeout(Duration::from_secs(10), running)
        .await
        .expect("the run ends soon after the cancel")
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(run.status.as_str(), "cancelled");
    assert_eq!(world.child.abandoned.load(Ordering::SeqCst), 1);
    world.assert_nothing_left(source).await;
    let (status, refused) = world.cancel(&world.owner, job).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(error_code(&refused), "conflict");
    world.finish().await;
}

#[tokio::test]
async fn a_job_whose_server_stopped_runs_again_once() {
    let world = World::new().await;
    let (job, source) = world.queued(&world.owner, None).await;
    world.child.hold();
    let running = tokio::spawn(world.imports.clone().run_next());
    world.child.started().await;
    // The server stops in the middle: nothing settles the claim.
    running.abort();
    assert!(running.await.unwrap_err().is_cancelled());
    world.imports.recover().await;
    assert_eq!(world.job(&world.owner, job).await["status"], "running");

    world.expire_lease(job).await;
    world.child.release(0);
    // Another process, as after a restart.
    let restarted = import_service(
        world.pool.clone(),
        world.child.clone(),
        world.store.clone(),
        2,
    );
    restarted.recover().await;
    assert_eq!(world.job(&world.owner, job).await["status"], "queued");
    assert!(world.reserved(source).await);
    assert!(restarted.clone().run_next().await.is_none());
    world.pass_retry_delay().await;
    let run = restarted.run_next().await.unwrap().unwrap();
    assert_eq!(run.status.as_str(), "succeeded", "{run:?}");
    assert_eq!(world.assets().await, 1);
    assert!(!world.reserved(source).await);
    world.finish().await;
}

#[tokio::test]
async fn the_loop_recovers_a_lost_job_also_with_no_format() {
    let world = World::new().await;
    let (job, _) = world.queued(&world.owner, None).await;
    world.child.hold();
    let running = tokio::spawn(world.imports.clone().run_next());
    world.child.started().await;
    running.abort();
    assert!(running.await.unwrap_err().is_cancelled());
    world.expire_lease(job).await;
    let (shutdown, _) = watch::channel(false);
    let import_loop = ImportLoop::spawn(Some(world.without_formats()), &shutdown);
    world.wait_until_status(job, "queued").await;
    shutdown.send(true).unwrap();
    import_loop.stopped().await;
    world.finish().await;
}

#[tokio::test]
async fn a_lease_that_ends_while_the_child_runs_settles_nothing() {
    let world = World::new().await;
    let (job, source) = world.queued(&world.owner, None).await;
    world.child.hold();
    let running = tokio::spawn(world.imports.clone().run_next());
    world.child.started().await;
    world.expire_lease(job).await;
    world.child.release(1);
    let run = running.await.unwrap().unwrap();
    assert!(run.is_err(), "{run:?}");
    assert_eq!(world.job(&world.owner, job).await["status"], "running");
    assert_eq!(world.assets().await, 0);
    assert!(world.reserved(source).await);
    world.imports.recover().await;
    assert_eq!(world.job(&world.owner, job).await["status"], "queued");
    assert!(world.reserved(source).await);
    world.finish().await;
}

#[tokio::test]
async fn a_job_lost_twice_fails() {
    let world = World::new().await;
    let (job, source) = world.queued(&world.owner, None).await;
    for _ in 0..2 {
        world.child.hold();
        let running = tokio::spawn(world.imports.clone().run_next());
        world.child.started().await;
        running.abort();
        assert!(running.await.unwrap_err().is_cancelled());
        world.expire_lease(job).await;
        world.imports.recover().await;
        world.pass_retry_delay().await;
    }
    let view = world.job(&world.owner, job).await;
    assert_eq!(view["status"], "failed", "{view}");
    assert_eq!(view["error"]["code"], "internal");
    world.assert_nothing_left(source).await;
    world.finish().await;
}

#[tokio::test]
async fn a_child_that_somebody_killed_is_tried_twice_more() {
    let world = World::new().await;
    let (job, source) = world.queued(&world.owner, None).await;
    for (run, expected) in ["queued", "queued", "failed"].into_iter().enumerate() {
        world.child.fail(OfficeError::Overloaded {
            retry_after_secs: 10,
        });
        let view = world.imports.clone().run_next().await.unwrap().unwrap();
        assert_eq!(view.status.as_str(), expected, "run {run}");
        assert_eq!(world.reserved(source).await, expected == "queued");
        world.pass_retry_delay().await;
    }
    let view = world.job(&world.owner, job).await;
    assert_eq!(view["error"]["code"], "unavailable");
    world.assert_nothing_left(source).await;
    world.finish().await;
}

#[tokio::test]
async fn a_source_storage_did_not_give_is_read_again_after_a_wait() {
    let world = World::new().await;
    let (_, source) = world.queued(&world.owner, None).await;
    world.store.failing_reads.store(1, Ordering::SeqCst);
    let first = world.imports.clone().run_next().await.unwrap().unwrap();
    assert_eq!(first.status.as_str(), "queued", "{first:?}");
    assert!(world.reserved(source).await);
    assert!(world.imports.clone().run_next().await.is_none());

    world.pass_retry_delay().await;
    let second = world.imports.clone().run_next().await.unwrap().unwrap();
    assert_eq!(second.status.as_str(), "succeeded", "{second:?}");
    assert_eq!(world.assets().await, 1);
    assert!(!world.reserved(source).await);
    world.finish().await;
}

#[tokio::test]
async fn storage_that_stays_away_fails_the_job_as_unavailable() {
    let world = World::new().await;
    let (job, source) = world.queued(&world.owner, None).await;
    world.store.failing_reads.store(3, Ordering::SeqCst);
    for (run, expected) in ["queued", "queued", "failed"].into_iter().enumerate() {
        let view = world.imports.clone().run_next().await.unwrap().unwrap();
        assert_eq!(view.status.as_str(), expected, "run {run}");
        world.pass_retry_delay().await;
    }
    let view = world.job(&world.owner, job).await;
    assert_eq!(view["error"]["code"], "unavailable", "{view}");
    assert_eq!(world.child.runs.load(Ordering::SeqCst), 0);
    world.assert_nothing_left(source).await;
    world.finish().await;
}

#[tokio::test]
async fn a_job_of_a_format_this_server_cannot_import_fails() {
    let world = World::new().await;
    let (older, source) = world.queued(&world.owner, None).await;
    // As a newer server queued it, in the middle of a deploy.
    sqlx::query("UPDATE office_import_jobs SET format = 'pptx' WHERE id = $1")
        .bind(older)
        .execute(&world.pool)
        .await
        .unwrap();
    let (younger, _) = world.queued(&world.owner, None).await;

    // Every known format is claimed, so the unimportable job ends failed instead of
    // waiting, and the importable one behind it still runs.
    let run = world.imports.clone().run_next().await.unwrap().unwrap();
    assert_eq!((run.id, run.status.as_str()), (older, "failed"), "{run:?}");
    assert_eq!(
        run.error.as_ref().map(|error| error.code.as_str()),
        Some("unsupported_media_type"),
        "{run:?}"
    );
    assert_eq!(world.job(&world.owner, older).await["status"], "failed");
    assert!(!world.reserved(source).await);
    let run = world.imports.clone().run_next().await.unwrap().unwrap();
    assert_eq!((run.id, run.status.as_str()), (younger, "succeeded"));
    assert!(world.imports.clone().run_next().await.is_none());
    world.finish().await;
}

#[tokio::test]
async fn a_file_the_child_refuses_fails_at_once() {
    let world = World::new().await;
    let (job, source) = world.queued(&world.owner, None).await;
    world.child.fail(OfficeError::Invalid);
    world.imports.clone().run_next().await.unwrap().unwrap();
    let view = world.job(&world.owner, job).await;
    assert_eq!(view["error"]["code"], "invalid_request", "{view}");
    assert_eq!(world.child.runs.load(Ordering::SeqCst), 1);
    world.assert_nothing_left(source).await;
    world.finish().await;
}

#[tokio::test]
async fn the_source_does_not_count_against_the_sheet_it_becomes() {
    let world = World::new().await;
    let (_, source) = world.queued(&world.owner, None).await;
    // With the source reserved the organization is exactly full.
    world.set_used_bytes(LIMIT - XLSX.len() as u64).await;
    let run = world.imports.clone().run_next().await.unwrap().unwrap();
    assert_eq!(run.status.as_str(), "succeeded", "{run:?}");
    assert!(!world.reserved(source).await);
    world.finish().await;
}

#[tokio::test]
async fn a_full_organization_fails_the_job_and_keeps_no_asset() {
    let world = World::new().await;
    let (job, source) = world.queued(&world.owner, None).await;
    world.set_used_bytes(LIMIT).await;
    world.imports.clone().run_next().await.unwrap().unwrap();
    let view = world.job(&world.owner, job).await;
    assert_eq!(view["status"], "failed", "{view}");
    assert_eq!(view["error"]["code"], "workspace_storage_limit_reached");
    world.assert_nothing_left(source).await;
    world.finish().await;
}

#[tokio::test]
async fn pruning_keeps_the_source_of_a_waiting_job() {
    let world = World::new().await;
    let (_, source) = world.queued(&world.owner, None).await;
    let other = world.upload(&world.owner, "Old.xlsx", XLSX).await;
    sqlx::query("UPDATE workspace_upload_reservations SET expires_at = now() - interval '1 hour'")
        .execute(&world.pool)
        .await
        .unwrap();
    prune_expired_committed(&world.pool, world.org_id)
        .await
        .unwrap();
    assert!(world.reserved(source).await);
    assert!(!world.reserved(other).await);
    world.finish().await;
}

#[tokio::test]
async fn one_person_has_one_job_running() {
    let world = World::new().await;
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    let (first, _) = world.queued(&world.owner, None).await;
    let (second, _) = world.queued(&world.owner, None).await;
    let (third, _) = world.queued(&budi, None).await;
    world.child.hold();
    let running_first = tokio::spawn(world.imports.clone().run_next());
    world.child.started().await;
    // The second job of the owner is older than budi's, and is passed over.
    let running_third = tokio::spawn(world.imports.clone().run_next());
    world.child.started().await;
    assert_eq!(world.job(&world.owner, first).await["status"], "running");
    assert_eq!(world.job(&world.owner, second).await["status"], "queued");
    assert_eq!(world.job(&budi, third).await["status"], "running");
    // Both slots are taken.
    assert!(world.imports.clone().run_next().await.is_none());
    world.child.release(2);
    running_first.await.unwrap().unwrap().unwrap();
    running_third.await.unwrap().unwrap().unwrap();
    assert_eq!(world.job(&world.owner, second).await["status"], "queued");
    world.finish().await;
}

#[tokio::test]
async fn the_server_runs_no_more_children_than_it_has_slots() {
    let world = World::new().await;
    let budi = world.member("budi.santoso@sinar-abadi.test").await;
    let sari = world.member("sari.dewi@sinar-abadi.test").await;
    let owner = world.owner.clone();
    for who in [&owner, &budi] {
        world.queued(who, None).await;
    }
    let (third, _) = world.queued(&sari, None).await;
    world.child.hold();
    let running: Vec<_> = (0..2)
        .map(|_| tokio::spawn(world.imports.clone().run_next()))
        .collect();
    world.child.started().await;
    world.child.started().await;
    // Sari has no job running, so only the two slots keep this one waiting.
    assert!(world.imports.clone().run_next().await.is_none());
    assert_eq!(world.job(&sari, third).await["status"], "queued");
    assert_eq!(world.child.runs.load(Ordering::SeqCst), 2);
    world.child.release(2);
    for run in running {
        run.await.unwrap().unwrap().unwrap();
    }
    let run = world.imports.clone().run_next().await.unwrap().unwrap();
    assert_eq!(run.status.as_str(), "succeeded", "{run:?}");
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_loop_runs_what_is_queued_and_ends_with_the_server() {
    let world = World::new().await;
    let (stop, stopped) = watch::channel(false);
    let looping = tokio::spawn(run_import_loop(world.imports.clone(), stopped));
    let (job, _) = world.queued(&world.owner, None).await;
    let done = tokio::time::timeout(Duration::from_secs(20), async {
        while world.job(&world.owner, job).await["status"] != "succeeded" {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });
    done.await.expect("the loop runs the job");
    world.child.started().await;

    // A job still running when the server stops is left to the lease.
    world.child.hold();
    let (held, _) = world.queued(&world.owner, None).await;
    tokio::time::timeout(Duration::from_secs(20), world.child.started())
        .await
        .expect("the loop claims the second job");
    stop.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(10), looping)
        .await
        .expect("the loop ends")
        .unwrap();
    assert_eq!(world.job(&world.owner, held).await["status"], "running");
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn settlement_attach_and_space_delete_at_once_do_not_deadlock() {
    let world = World::new().await;
    for round in 0..20 {
        let space = world.space(&format!("Project {round}"), "company").await;
        let (job, _) = world.queued(&world.owner, Some(space)).await;
        let other = world.upload(&world.owner, "Notes.xlsx", XLSX).await;
        let request = |method: &'static str, uri: String, body: Option<Value>| {
            let app = world.app();
            let who = world.owner.clone();
            tokio::spawn(async move { send(app, who, method, &uri, body).await })
        };
        let attach = request(
            "POST",
            "/v1/workspace/files".to_owned(),
            Some(json!({ "blobId": other, "spaceId": space })),
        );
        let delete = request("DELETE", format!("/v1/workspace/spaces/{space}"), None);
        let run = tokio::spawn(world.imports.clone().run_next());
        let (attach, delete, run) = tokio::join!(attach, delete, run);
        let ((attached, file), (deleted, gone)) = (attach.unwrap(), delete.unwrap());
        assert!(attached.as_u16() < 500, "round {round}: {file}");
        assert!(deleted.as_u16() < 500, "round {round}: {gone}");
        run.unwrap().unwrap().unwrap();
        let view = world.job(&world.owner, job).await;
        let status = view["status"].as_str().unwrap();
        assert!(
            status == "succeeded" || view["error"]["code"] != "internal",
            "round {round}: {view}"
        );
        assert!(matches!(status, "succeeded" | "failed"), "{view}");
    }
    world.finish().await;
}

#[tokio::test]
async fn a_job_queued_before_the_closing_fails_and_gives_up_its_source() {
    let world = World::closed().await;
    let source = world.upload(&world.owner, "Office budget.xlsx", XLSX).await;

    // A start now refuses on /format and leaves no job row.
    let (status, body) = world
        .start(&world.owner, json!({ "blobId": source, "format": "xlsx" }))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(error_code(&body), "invalid_request", "{body}");
    let fields: Vec<&str> = body["error"]["errors"]
        .as_array()
        .map(|errors| {
            errors
                .iter()
                .filter_map(|error| error["field"].as_str())
                .collect()
        })
        .unwrap_or_default();
    assert!(fields.contains(&"/format"), "{body}");
    let queued: i64 =
        sqlx::query_scalar("SELECT count(*) FROM office_import_jobs WHERE org_id = $1")
            .bind(world.org_id)
            .fetch_one(&world.pool)
            .await
            .unwrap();
    assert_eq!(queued, 0, "the refused start leaves no job row");

    // The job queued before the closing is claimed, ends failed with
    // unsupported_media_type, and its source reservation is released.
    assert!(world.reserved(source).await);
    let job = world.queued_direct(&world.owner, source).await;
    let run = world.imports.clone().run_next().await.unwrap().unwrap();
    assert_eq!(run.status.as_str(), "failed", "{run:?}");
    assert_eq!(
        run.error.as_ref().map(|error| error.code.as_str()),
        Some("unsupported_media_type"),
        "{run:?}"
    );
    assert!(!world.reserved(source).await);
    assert!(world.reclaim_scheduled(source).await);
    let view = world.job(&world.owner, job).await;
    assert_eq!(view["status"], "failed", "{view}");
    assert_eq!(view["error"]["code"], "unsupported_media_type", "{view}");
    assert!(world.imports.clone().run_next().await.is_none());
    world.finish().await;
}

#[tokio::test]
async fn a_closed_kind_job_whose_source_is_broken_fails_without_running_the_child() {
    let world = World::closed().await;
    // No readable file behind the upload, and the child would refuse it anyway: the
    // closed kind is judged first, so neither changes the answer.
    let source = world
        .upload(&world.owner, "Office budget.xlsx", b"not a workbook")
        .await;
    world.child.fail(OfficeError::Invalid);
    assert!(world.reserved(source).await);
    let job = world.queued_direct(&world.owner, source).await;

    let run = world.imports.clone().run_next().await.unwrap().unwrap();
    assert_eq!(run.status.as_str(), "failed", "{run:?}");
    assert_eq!(
        run.error.as_ref().map(|error| error.code.as_str()),
        Some("unsupported_media_type"),
        "{run:?}"
    );
    assert_eq!(world.child.runs.load(Ordering::SeqCst), 0);
    assert!(!world.reserved(source).await);
    assert!(world.reclaim_scheduled(source).await);
    let view = world.job(&world.owner, job).await;
    assert_eq!(view["error"]["code"], "unsupported_media_type", "{view}");
    world.finish().await;
}
