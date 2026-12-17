//! Workspace settings (`ACHILLES_WORKSPACE_ORG_QUOTA_BYTES`), part of [`crate::config::Config`].

use crate::config::{ConfigError, parse_u64_range};

const VAR_ORG_QUOTA_BYTES: &str = "ACHILLES_WORKSPACE_ORG_QUOTA_BYTES";

/// The same bounds and default as the meeting recording quota: 1 byte to 10 TiB, 50 GiB by default.
const ORG_QUOTA_BYTES_MIN: u64 = 1;
const ORG_QUOTA_BYTES_MAX: u64 = 10_995_116_277_760;
const DEFAULT_ORG_QUOTA_BYTES: u64 = 53_687_091_200;

/// Validated Workspace settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorkspaceConfig {
    /// The organization's Workspace storage quota in bytes.
    pub org_quota_bytes: u64,
}

/// Parses `ACHILLES_WORKSPACE_ORG_QUOTA_BYTES`, the org Workspace storage quota.
pub fn parse(non_empty: &impl Fn(&str) -> Option<String>) -> Result<WorkspaceConfig, ConfigError> {
    let org_quota_bytes = match non_empty(VAR_ORG_QUOTA_BYTES) {
        Some(raw) => parse_u64_range(
            &raw,
            ORG_QUOTA_BYTES_MIN,
            ORG_QUOTA_BYTES_MAX,
            VAR_ORG_QUOTA_BYTES,
        )?,
        None => DEFAULT_ORG_QUOTA_BYTES,
    };
    Ok(WorkspaceConfig { org_quota_bytes })
}
