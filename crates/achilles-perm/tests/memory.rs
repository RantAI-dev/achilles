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
    relations_do_not_imply_each_other,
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
    nested_usersets_are_followed,
    nested_userset_relation_must_match,
    parent_inherits_viewer_commenter_editor_only,
    owner_and_non_inherited_relations_do_not_inherit_through_parent,
    non_parent_object_subject_tuples_grant_nothing,
    team_space_asset_and_group_chains,
    canonical_workspace_ladder_works_within_depth_budget,
    multi_level_parent_chain_inherits,
    cycles_in_parent_userset_and_mixed_graphs_terminate,
    depth_limit_is_exact_at_sixteen_edges,
    parent_and_nested_userset_in_another_org_never_link,
    guest_inherits_explicit_space_parent_but_never_usersets,
    my_drive_has_zero_admin_bypass,
    delete_revokes_parent_and_nested_group_access,
);
