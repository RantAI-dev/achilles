//! Acceptance tests of the shared package module of `achilles_office::ooxml`.

#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

mod address;
mod color;
mod color_presets;
mod generated;
mod package;
mod relationships;
mod units;
mod xml_in;
mod xml_out;
