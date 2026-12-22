//! Share links on one asset (W4-2b, PR C): a token that signed-in members of the org open at
//! `/share/:token`. A link gives a role; it never writes a grant or a tuple.
//!
//! The access check (`access.rs`) decides whether a link opens; the `share_link.revoked` handler
//! (`outbox.rs`) names the users a revoke reaches. The creator's standing (`standing.rs`) and the
//! `expiresAt` rule (`expiry.rs`) are shared by create, change and open.

pub mod access;
mod create;
mod expiry;
pub(crate) mod gate;
mod list;
mod outbox;
mod read;
mod revoke;
mod standing;
mod update;

use uuid::Uuid;

pub use access::{LinkAccess, OpenedShareLink, link_access, link_access_by_id};
pub use outbox::ShareLinkOutboxHandler;
pub(crate) use outbox::write_revoked_for_trash;

use crate::assets::grants::AssetRole;

/// Most live links one asset may have. A link is live while it is neither revoked nor expired.
pub(crate) const MAX_LIVE_LINKS: i64 = 20;

/// The `conflict` message of the live-link cap.
pub(crate) const LIVE_LINKS_FULL: &str =
    "The asset already has 20 live share links. Revoke one or let one expire first.";

/// Who may open a link: members of the org, or members and registered guests.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkAudience {
    Members,
    MembersAndGuests,
}

impl LinkAudience {
    /// The spelling the API sends and the table stores.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Members => "members",
            Self::MembersAndGuests => "members_and_guests",
        }
    }
}

/// What the list shows for one link. `CreatorInactive` means the creator no longer may share the
/// asset at the link's role (decision 9): the link answers as revoked when opened.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShareLinkStatus {
    Live,
    Expired,
    Revoked,
    CreatorInactive,
}

impl ShareLinkStatus {
    /// The spelling the API sends.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Live => "live",
            Self::Expired => "expired",
            Self::Revoked => "revoked",
            Self::CreatorInactive => "creator_inactive",
        }
    }
}

/// One share link as the API shows it. The token is never here: only the create response has it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShareLink {
    pub id: Uuid,
    pub asset_id: Uuid,
    pub role: AssetRole,
    pub audience: LinkAudience,
    /// An RFC 3339 instant in UTC, or `None` for a link without an expiry.
    pub expires_at: Option<String>,
    pub status: ShareLinkStatus,
    pub created_by: Uuid,
    pub created_at: String,
}

/// The create response: the stored link, the token shown once, and the path a client opens.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreatedShareLink {
    pub link: ShareLink,
    /// 43 base64url characters. Only its sha256 is stored.
    pub token: String,
    /// `/share/<token>`.
    pub url: String,
}

/// Input to create one link. `expires_at` is an RFC 3339 instant; the service checks that it is in
/// the future and at most 365 days ahead.
#[derive(Clone, Debug)]
pub struct CreateShareLink {
    pub role: AssetRole,
    pub audience: LinkAudience,
    pub expires_at: Option<String>,
}

/// Input to change one link. `role: None` leaves the role as it is. `expires_at` is the same
/// three-way choice the HTTP body makes: the outer `None` leaves the date as it is,
/// `Some(None)` takes the end date off, and `Some(Some(raw))` sets the date to `raw`.
#[derive(Clone, Debug, Default)]
pub struct UpdateShareLink {
    pub role: Option<AssetRole>,
    pub expires_at: Option<Option<String>>,
}

/// One page of the links on one asset, newest first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShareLinkList {
    pub data: Vec<ShareLink>,
    pub next_cursor: Option<String>,
}
