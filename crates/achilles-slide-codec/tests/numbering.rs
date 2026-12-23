#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! R10: the number of a paragraph and its sign.

mod shared;

use achilles_slide_codec::numbering::{Numbering, sign};
use shared::cases;

#[test]
fn every_case_of_the_shared_table() {
    for case in cases("slide-number-cases.json") {
        let name = case["name"].as_str().unwrap();
        let mut numbering = Numbering::default();
        let signs: Vec<Option<String>> = case["paragraphs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|paragraph| {
                let written = paragraph["numbering"].as_str().unwrap();
                let number = numbering.take(
                    paragraph["level"].as_u64().unwrap() as u8,
                    paragraph["list"].as_str().unwrap(),
                    written,
                    paragraph["start"].as_u64().map(|start| start as u16),
                );
                number.map(|number| sign(number, written))
            })
            .collect();
        let wanted: Vec<Option<String>> = case["signs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|sign| sign.as_str().map(str::to_owned))
            .collect();
        assert_eq!(signs, wanted, "{name}");
    }
}

#[test]
fn a_level_past_the_ninth_is_the_ninth() {
    let mut numbering = Numbering::default();
    assert_eq!(numbering.take(8, "number", "1.", None), Some(1));
    assert_eq!(numbering.take(200, "number", "1.", None), Some(2));
}
