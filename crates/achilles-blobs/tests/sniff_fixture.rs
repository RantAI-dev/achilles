//! Media types recognised from an object's first bytes, over the fixture shared with the TypeScript
//! copy in `apps/web/src/lib/mediaSniff.ts`. Room media accepts a blob only when this agrees with its
//! declared type. Written by the lead before the build; do not edit to make it pass.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]
#![allow(clippy::indexing_slicing, reason = "tests")]

use achilles_blobs::sniff::{SNIFF_PREFIX_BYTES, detect};
use serde_json::Value;

// Compiled in, so a changed fixture rebuilds this test instead of a stale binary reading a path.
const FIXTURE: &str =
    include_str!("../../../apps/web/src/lib/__tests__/fixtures/media-sniff-cases.json");

#[test]
fn every_fixture_case_detects_the_expected_type() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() >= 20, "the fixture lost cases");
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let prefix = hex::decode(case["prefixHex"].as_str().unwrap()).unwrap();
        let expected = case["expect"].as_str();
        assert_eq!(detect(&prefix), expected, "case {name}");
    }
}

#[test]
fn the_prefix_is_64_bytes_and_bytes_past_it_change_nothing() {
    assert_eq!(SNIFF_PREFIX_BYTES, 64);
    let mut png = hex::decode("89504e470d0a1a0a0000000d49484452").unwrap();
    png.resize(200, 0);
    assert_eq!(detect(&png), Some("image/png"));
    // "webm" beyond byte 64 does not count.
    let mut ebml = hex::decode("1a45dfa3").unwrap();
    ebml.resize(64, 0);
    ebml.extend_from_slice(b"webm");
    assert_eq!(detect(&ebml), None);
}
