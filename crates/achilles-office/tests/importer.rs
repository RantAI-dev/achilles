#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
//! How a format registers its importer: implement [`OfficeImporter`], then one `with` line.

use std::sync::Arc;
use std::time::Duration;

use achilles_core::asset_kind::AssetKind;
use achilles_office::{
    ChildLimits, Dropped, ImportContext, ImportPayload, OfficeFormat, OfficeImporter,
    OfficeImporters,
};
use uuid::Uuid;

/// A stand-in for the importer of a format. A real one names the task it added to
/// `office-worker` and keeps the default `prepare` while its payload is the update.
struct StubImporter;

impl OfficeImporter for StubImporter {
    fn asset_kind(&self) -> AssetKind {
        AssetKind::Sheet
    }

    fn task(&self) -> &'static str {
        "import-sheet"
    }

    fn limits(&self) -> ChildLimits {
        ChildLimits {
            wall: Duration::from_secs(60),
            heap_bytes: 1 << 30,
            output_bytes: 1 << 25,
        }
    }
}

#[tokio::test]
async fn a_registered_format_is_found_and_keeps_its_payload_as_the_update() {
    let importers = OfficeImporters::new().with(OfficeFormat::Csv, Arc::new(StubImporter));

    assert!(!importers.is_empty());
    assert!(importers.get(OfficeFormat::Xlsx).is_none());
    let importer = importers.get(OfficeFormat::Csv).expect("registered");

    let context = ImportContext {
        org_id: Uuid::now_v7(),
        person_id: Uuid::now_v7(),
        job_id: Uuid::now_v7(),
        format: OfficeFormat::Csv,
    };
    let answer = ImportPayload {
        dropped: vec![Dropped::new("charts", 1)],
        payload: vec![1, 2, 3],
    };
    let prepared = importer.prepare(context, answer, b"a,b").await.unwrap();
    assert_eq!(prepared.update, [1, 2, 3]);
    assert_eq!(prepared.dropped, [Dropped::new("charts", 1)]);
}

#[test]
fn a_server_without_importers_has_none() {
    let importers = OfficeImporters::new();
    assert!(importers.is_empty());
    assert!(importers.get(OfficeFormat::Csv).is_none());
}
