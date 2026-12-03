//! Pure shared types for every Achilles crate. No I/O lives here.

#[cfg(feature = "axum")]
mod axum_response;
pub mod config;
pub mod error;
pub mod error_codes;
pub mod ip_cidr;
pub mod mail;
pub mod request_id;
pub mod s3_config;
pub mod time;
