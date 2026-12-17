//! Workspace settings (`ACHILLES_WORKSPACE_ORG_QUOTA_BYTES`), part of [`crate::config::Config`].
//! W4-2c slice A stub: every body is `unimplemented!`, so the acceptance tests fail at run time.

#![allow(
    clippy::unimplemented,
    reason = "W4-2c slice A stub; the body is written by slice A"
)]

use crate::config::ConfigError;

/// Validated Workspace settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorkspaceConfig {
    /// The organization's Workspace storage quota in bytes.
    pub org_quota_bytes: u64,
}

/// Parses `ACHILLES_WORKSPACE_ORG_QUOTA_BYTES`, the org Workspace storage quota.
pub fn parse(_non_empty: &impl Fn(&str) -> Option<String>) -> Result<WorkspaceConfig, ConfigError> {
    unimplemented!("W4-2c slice A")
}
