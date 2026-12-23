//! CRDT document storage for Workspace assets (W4-3a). Yjs updates and zstd snapshots live in
//! PostgreSQL, with a gap-free `seq` per asset generation, size-aware compaction and checkpoints,
//! blob pins, and the quota and purge hooks. The crate has no HTTP or WebSocket route.

mod append;
mod blob_check;
mod block_estimate;
mod codec;
mod compact;
mod config;
mod duplicate;
mod error;
mod extract;
mod handler;
mod handler_checks;
mod hooks;
mod lock_order;
mod places;
mod policy;
mod read;
mod seed;
mod snapshot;
mod state;
mod store;
#[cfg(feature = "test-support")]
pub mod test_support;
mod update_cost;
mod value_reader;
mod versions;
mod wire;
mod worker;

pub use blob_check::{check_asset_images, check_org_blobs};
pub use block_estimate::{BlockEstimate, BlockLimits, encoded_document};
pub use compact::{CompactKind, CompactOutcome, MergePlan, Prepared, PromotePlan, RepinPlan};
pub use config::{CompactionPolicy, CrdtConfig};
pub use duplicate::CrdtDuplicateHook;
pub use error::CrdtError;
pub use extract::{CompactionExtractor, ExtractError, ExtractedContent};
pub use handler::{
    ApplyError, BlobCheckError, BoxFuture, ChangeRecorder, Changes, CrdtAssetHandler,
    HandlerLimits, HandlerViolation, RootKind,
};
pub use handler_checks::{check_first_content, index_behind_document, multi_value_deleted};
pub use hooks::{CrdtPurgeHook, CrdtQuotaContributor};
pub use places::{
    ExactPlace, LivenessCache, NominalPlace, PlaceIndex, Resolution, ResolvedBlock, StagedPlaces,
    StagedRange, resolve_build, resolve_update,
};
#[cfg(any(test, feature = "test-support"))]
pub use places::{intern_comparisons, reset_intern_comparisons};
pub use policy::{HeadStats, SnapshotKind, decide};
pub use seed::SeedSnapshot;
pub use snapshot::{PgSnapshotStore, SnapshotMeta, SnapshotStore, StorageBackend};
pub use state::{DocState, StoredUpdate, UpdateAck};
pub use store::{CommitSeam, CrdtStore};
pub use update_cost::{BlockIndex, StagedBlocks, UpdateTooCostly, check_update_cost};
pub use value_reader::{Head, ValueReader};
pub use versions::{
    RestoreOutcome, Restored, Retention, SupersededVersion, ThinningCursor, ThinningLimits,
    ThinningOutcome, ThinningReport, UnsettledRestore, VERSION_THINNING_FIRST_DELAY,
    VERSION_THINNING_INTERVAL, Version, VersionAuthor, VersionChange, VersionCursor, VersionDenied,
    VersionError, VersionGuard, VersionPage, VersionScope, expired_versions,
    run_version_thinning_loop, run_version_thinning_once,
};
pub use wire::{
    AnyValues, Wid, WireBlock, WireBlockKind, WireClient, WireContent, WireDeleteClient, WireError,
    WireItem, WireParent, WireTypeRef, WireUpdate,
};
pub use worker::run_compaction_worker;

/// The generation of a new head. Only a restore (W4-3b) bumps it.
pub const INITIAL_GENERATION: i64 = 1;

/// A document counting offsets in UTF-16 units like Yjs; yrs' byte counting splits surrogate pairs on delete and panics at the next encode.
pub fn new_document() -> yrs::Doc {
    yrs::Doc::with_options(yrs::Options {
        offset_kind: yrs::OffsetKind::Utf16,
        // Clients clean up their own formats, so an apply does no work the update never asked for.
        cleanup_formatting: false,
        ..Default::default()
    })
}
