//! Centralized ReBAC permission engine (docs/ARCHITECTURE.md §4.2).
//!
//! Callers ask [`PermissionService::check`] and [`PermissionService::list_objects`]; they never
//! query `permission_tuples` themselves. W1 ships the flat evaluator (direct tuples plus one
//! userset hop); W3 replaces the evaluator behind the same trait.
//!
//! Guest isolation, locked from W1: a guest subject never gains access through a userset and never
//! reaches an `org` or `team` object.

mod error;
mod memory;
mod policy;
mod postgres;
mod service;
mod types;
mod writer;

pub use error::PermError;
pub use memory::MemoryPermissionService;
pub use postgres::PgPermissionService;
pub use service::{BoxFuture, PermissionService, require};
pub use types::{
    ObjectRef, ObjectType, OrgId, Relation, Subject, SubjectType, Tuple, TupleSubject, Userset,
};
pub use writer::PgTupleWriter;
