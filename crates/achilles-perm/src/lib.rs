//! Centralized ReBAC permission engine (docs/ARCHITECTURE.md §4.2).
//!
//! Callers ask [`PermissionService::check`] and [`PermissionService::list_objects`]; they never
//! query `permission_tuples` themselves. W4 provides the hierarchical evaluator behind the same
//! trait (direct tuples, recursive usersets, and `parent` inheritance for inherited relations up
//! to 16 edges).
//!
//! Guest isolation, locked from W1 and refined in W4: a guest subject never expands usersets,
//! never reaches an `org`, `team`, or `group` object, and only inherits across `parent` edges from
//! explicit non-group direct grants on inherited relations.

mod error;
mod memory;
mod policy;
mod postgres;
mod service;
mod types;
mod writer;

pub use error::PermError;
pub use memory::MemoryPermissionService;
pub use policy::SPACE_READ_RELATIONS;
pub use postgres::PgPermissionService;
#[doc(hidden)]
pub use postgres::{LIST_GUEST_PARENT_SHALLOW_SQL, LIST_RECURSIVE_SHALLOW_SQL};
pub use service::{BoxFuture, PermissionService, require};
pub use types::{
    ObjectRef, ObjectType, OrgId, Relation, Subject, SubjectType, Tuple, TupleSubject, Userset,
};
pub use writer::PgTupleWriter;
