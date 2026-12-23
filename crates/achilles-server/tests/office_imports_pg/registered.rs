//! A CSV upload through the service with what boot registers: the importer and the real child.

use std::sync::Arc;

use achilles_crdt::CrdtStore;
use achilles_office::OfficeWorker;
use achilles_server::office::registered_importers;
use achilles_sheet_codec::{CellContent, Pos};
use axum::http::StatusCode;
use serde_json::json;
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{Transact, Update};

use super::support::{World, service_with};

const CONTACTS: &str = "Nama;Telepon;Saldo\r\nRina Wijaya;007;1250.5\r\nBudi Santoso;=1+1;TRUE\r\n";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_csv_upload_becomes_a_sheet_with_its_cells() {
    let world = World::new().await;
    let source = world
        .upload(&world.owner, "Daftar kontak.csv", CONTACTS.as_bytes())
        .await;
    let body = json!({ "blobId": source, "format": "csv" });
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
    assert_eq!(view["dropped"], json!([]));
    let asset: Uuid = view["resultAssetId"].as_str().unwrap().parse().unwrap();
    let uri = format!("/v1/workspace/assets/{asset}");
    let (status, sheet) = world.request(&world.owner, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{sheet}");
    assert_eq!(sheet["kind"], "sheet");
    assert_eq!(sheet["title"], "Daftar kontak");
    assert!(!world.reserved(source).await);
    assert!(world.reclaim_scheduled(source).await);

    let stored = CrdtStore::new(world.pool.clone())
        .load_state(world.org_id, asset)
        .await
        .unwrap();
    assert!(stored.updates.is_empty());
    let doc = achilles_crdt::new_document();
    let first = Update::decode_v1(&stored.snapshot.unwrap()).unwrap();
    doc.transact_mut().apply_update(first).unwrap();
    let workbook = achilles_sheets::project(&doc).unwrap();
    let cell = |row, col| workbook.sheets[0].cells.get(&Pos::new(row, col)).cloned();
    let text = |value: &str| Some(CellContent::Text(value.to_owned()));
    assert_eq!(cell(1, 1), text("Nama"));
    assert_eq!(cell(2, 2), text("007"));
    assert_eq!(cell(2, 3), Some(CellContent::Number(1250.5)));
    assert_eq!(cell(3, 2), text("=1+1"));
    assert_eq!(cell(3, 3), Some(CellContent::Bool(true)));
    world.finish().await;
}
