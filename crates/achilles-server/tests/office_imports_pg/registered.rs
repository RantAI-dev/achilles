//! Uploads through the service with what boot registers: the importers and the real child.

use std::sync::Arc;

use achilles_crdt::CrdtStore;
use achilles_office::OfficeWorker;
use achilles_server::office::registered_importers;
use achilles_sheet_codec::{CellContent, Pos, Workbook};
use axum::http::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{Transact, Update};

use super::support::{World, service_with};

const CONTACTS: &str = "Nama;Telepon;Saldo\r\nRina Wijaya;007;1250.5\r\nBudi Santoso;=1+1;TRUE\r\n";

/// The job of an upload of `file` that boot's importer of `format` ran, and the new document.
async fn imported(world: &World, name: &str, file: &[u8], format: &str) -> (Value, Workbook) {
    let source = world.upload(&world.owner, name, file).await;
    let body = json!({ "blobId": source, "format": format });
    let (status, job) = world.start(&world.owner, body).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{job}");

    let child = OfficeWorker::with_program(env!("CARGO_BIN_EXE_achilles-server"));
    let service = service_with(
        world.pool.clone(),
        Arc::new(child),
        world.store.clone(),
        1,
        registered_importers(),
    );
    let run = service.run_next().await.unwrap().unwrap();
    assert_eq!(run.status.as_str(), "succeeded", "{run:?}");

    let id = job["id"].as_str().unwrap().parse().unwrap();
    let view = world.job(&world.owner, id).await;
    assert!(!world.reserved(source).await);
    assert!(world.reclaim_scheduled(source).await);

    let asset: Uuid = view["resultAssetId"].as_str().unwrap().parse().unwrap();
    let stored = CrdtStore::new(world.pool.clone())
        .load_state(world.org_id, asset)
        .await
        .unwrap();
    assert!(stored.updates.is_empty());
    let doc = achilles_crdt::new_document();
    let first = Update::decode_v1(&stored.snapshot.unwrap()).unwrap();
    doc.transact_mut().apply_update(first).unwrap();
    (view, achilles_sheets::project(&doc).unwrap())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_csv_upload_becomes_a_sheet_with_its_cells() {
    let world = World::new().await;
    let file = CONTACTS.as_bytes();
    let (view, workbook) = imported(&world, "Daftar kontak.csv", file, "csv").await;
    assert_eq!(view["dropped"], json!([]));
    let asset: Uuid = view["resultAssetId"].as_str().unwrap().parse().unwrap();
    let uri = format!("/v1/workspace/assets/{asset}");
    let (status, sheet) = world.request(&world.owner, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{sheet}");
    assert_eq!(sheet["kind"], "sheet");
    assert_eq!(sheet["title"], "Daftar kontak");

    let cell = |row, col| workbook.sheets[0].cells.get(&Pos::new(row, col)).cloned();
    let text = |value: &str| Some(CellContent::Text(value.to_owned()));
    assert_eq!(cell(1, 1), text("Nama"));
    assert_eq!(cell(2, 2), text("007"));
    assert_eq!(cell(2, 3), Some(CellContent::Number(1250.5)));
    assert_eq!(cell(3, 2), text("=1+1"));
    assert_eq!(cell(3, 3), Some(CellContent::Bool(true)));
    world.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_xlsx_upload_becomes_a_sheet_and_says_what_it_left_out() {
    let world = World::new().await;
    let file = include_bytes!("../../../achilles-sheet-files/tests/fixtures/review-notes.xlsx");
    let (view, workbook) = imported(&world, "Review notes.xlsx", file, "xlsx").await;
    let comments = json!({ "feature": "comments", "count": 1 });
    let dropped = view["dropped"].as_array().unwrap();
    assert!(dropped.contains(&comments), "{view}");
    let score = workbook.sheets[0].cells.get(&Pos::new(3, 2));
    assert_eq!(score, Some(&CellContent::Number(94.0)));
    world.finish().await;
}
