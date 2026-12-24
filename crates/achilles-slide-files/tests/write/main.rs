#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! A deck written as a .pptx: what our own import guard takes, what stands in the parts, and what
//! is left out.

mod content;
mod golden;
mod package;
#[path = "../read_support/mod.rs"]
mod read_support;
mod round_trip;
mod support;

/// The codec's reading of the shared cases, so that the parts here are the parts there.
#[path = "../../../achilles-slide-codec/tests/shared/mod.rs"]
mod shared;
