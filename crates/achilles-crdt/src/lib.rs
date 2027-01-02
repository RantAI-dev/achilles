//! The storage hooks of CRDT assets: the quota contributor, the purge hook and the duplicate
//! hook over the `crdt_*` tables, plus the organization and head locks they take and the
//! snapshot copy the duplicate makes. The crate has no HTTP or WebSocket route.

mod codec;
mod duplicate;
mod error;
mod hooks;
mod lock_order;
mod snapshot;

pub use duplicate::CrdtDuplicateHook;
pub use hooks::{CrdtPurgeHook, CrdtQuotaContributor};
