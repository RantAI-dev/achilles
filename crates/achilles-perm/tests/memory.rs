#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The contract suite against `MemoryPermissionService`. Runs in every `cargo test`.
//! Written by the lead before the build; do not edit to make a test pass.

mod suite;

use achilles_perm::{MemoryPermissionService, OrgId, PermError, PermissionService, Tuple};

struct Memory(MemoryPermissionService);

impl Memory {
    async fn new() -> Self {
        Self(MemoryPermissionService::new())
    }

    async fn finish(self) {}
}

impl suite::Harness for Memory {
    fn service(&self) -> &dyn PermissionService {
        &self.0
    }

    async fn write(&self, org: OrgId, tuples: &[Tuple]) -> Result<(), PermError> {
        self.0.write(org, tuples)
    }

    async fn delete(&self, org: OrgId, tuples: &[Tuple]) -> Result<(), PermError> {
        self.0.delete(org, tuples)
    }
}

contract_suite!(Memory::new();
    no_tuple_denies,
    direct_tuple_grants,
    one_userset_hop_grants,
    userset_relation_must_match,
    two_hops_are_not_followed,
    relations_do_not_imply_each_other,
    object_subject_tuples_grant_nothing,
    other_org_tuples_never_count,
    subject_type_is_part_of_identity,
    list_objects_matches_check,
    delete_revokes,
    write_and_delete_are_idempotent,
    require_denies_with_denied,
    guest_never_expands_usersets,
    guest_direct_tuples_on_other_types_are_allowed,
    guest_cannot_be_written_on_org_or_team,
    guest_on_org_or_team_is_denied_on_read,
);
