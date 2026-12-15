//! The validated asset list query: which view, which filters, which sort, how many.

use uuid::Uuid;

/// The list a caller asked for. `spaceId` is a filter on every view, never a variant.
#[non_exhaustive]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum View {
    MyDrive,
    SharedWithMe,
    Starred,
    Space,
}

/// One sort key of the asset lists.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AssetSortKey {
    UpdatedAt,
    Title,
    Owner,
    Kind,
    Space,
}

impl AssetSortKey {
    /// The canonical cursor spelling without a direction prefix.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UpdatedAt => "updatedAt",
            Self::Title => "title",
            Self::Owner => "owner",
            Self::Kind => "kind",
            Self::Space => "space",
        }
    }
}

/// A sort key with its direction. The default is `-updatedAt`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AssetSort {
    pub key: AssetSortKey,
    pub descending: bool,
}

impl Default for AssetSort {
    fn default() -> Self {
        Self {
            key: AssetSortKey::UpdatedAt,
            descending: true,
        }
    }
}

impl AssetSort {
    /// The canonical cursor spelling, with `-` for descending.
    #[must_use]
    pub fn as_str(self) -> String {
        if self.descending {
            format!("-{}", self.key.as_str())
        } else {
            self.key.as_str().to_owned()
        }
    }
}

/// A validated `GET /v1/workspace/assets` query.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetListQuery {
    pub view: View,
    pub space_id: Option<Uuid>,
    pub q: Option<String>,
    pub kinds: Vec<achilles_core::asset_kind::AssetKind>,
    pub owner_id: Option<Uuid>,
    pub sort: AssetSort,
    pub limit: i64,
}
