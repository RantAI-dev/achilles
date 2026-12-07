//! Shared serde helpers for partial-update request bodies.

use serde::{Deserialize, Deserializer};

/// Preserves the difference between an omitted field (`None`) and an explicit `null` (`Some(None)`).
pub(crate) fn deserialize_present<'de, T, D>(deserializer: D) -> Result<Option<T>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}
