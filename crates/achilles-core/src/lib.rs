//! Pure shared types for every Achilles crate. No I/O lives here.

#[cfg(feature = "axum")]
mod axum_response;
pub mod config;
pub mod error;
pub mod error_codes;
pub mod request_id;
