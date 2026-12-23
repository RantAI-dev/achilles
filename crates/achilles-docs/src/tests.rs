//! Unit tests of the converter and the change rules. Each test states its own yrs document, for the
//! shapes the acceptance fixtures do not build.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]

mod bound;
mod convert;
mod export;
mod property;
mod validate;
