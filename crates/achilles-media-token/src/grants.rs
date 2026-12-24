//! What a token grants, with the names LiveKit gives the claims.

use std::collections::HashMap;
use std::fmt;

use serde::{Deserialize, Serialize};

/// Who the bearer is and what they may do.
///
/// Claims for telephony, agents and room presets are not here: nothing in this product uses
/// them, and a token that carries one simply does not grant it.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Grants {
    /// The claim `sub`. Empty for a token that calls the server API.
    pub identity: String,
    pub name: String,
    pub metadata: String,
    /// The kind of participant, such as `standard` or `egress`. Empty means standard.
    pub kind: String,
    pub attributes: HashMap<String, String>,
    pub video: Option<VideoGrant>,
    /// The SHA-256 of the request body, for a signed webhook.
    pub sha256: String,
}

/// Names whether there is something, never what.
impl fmt::Debug for Grants {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Grants").finish_non_exhaustive()
    }
}

/// The claim `video`: rights in one room, and rights for the server API.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VideoGrant {
    #[serde(skip_serializing_if = "is_false")]
    pub room_create: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub room_list: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub room_record: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub room_admin: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub room_join: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub room: String,
    /// Absent means granted, as in LiveKit. The same holds for the two below.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_publish: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_subscribe: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_publish_data: Option<bool>,
    /// The sources that may be published, such as `camera`. Empty means every source.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub can_publish_sources: Vec<String>,
    /// Absent means not granted. The same holds for everything below.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_update_own_metadata: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_subscribe_metrics: Option<bool>,
    #[serde(skip_serializing_if = "is_false")]
    pub hidden: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub recorder: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub agent: bool,
}

/// Names whether there is something, never what: a room name belongs to a claim.
impl fmt::Debug for VideoGrant {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VideoGrant").finish_non_exhaustive()
    }
}

/// serde hands the field over by reference.
fn is_false(value: &bool) -> bool {
    !*value
}
