//! Pure shared types for every Achilles crate. No I/O lives here.

mod app_env;
pub mod asset_kind;
#[cfg(feature = "axum")]
mod axum_response;
pub mod calls;
pub mod config;
pub mod crdt_config;
pub mod error;
pub mod error_codes;
pub mod idempotency;
pub mod ip_cidr;
pub mod mail;
pub mod media_config;
pub mod meetings;
pub mod office_config;
pub mod recording_config;
pub mod request_id;
pub mod s3_config;
pub mod team_events;
pub mod team_space;
pub mod team_work;
#[cfg(test)]
mod test_support;
pub mod time;
pub mod workspace_config;
pub mod workspace_hooks;
