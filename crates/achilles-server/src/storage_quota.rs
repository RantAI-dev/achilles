//! The org storage quota contributors, built from one list. The quota guards and the storage read
//! take the slice `wire` returns, and the hooks register the same instances, so a contributor added
//! to `boot_contributors` reaches every check and the read.

use std::sync::Arc;

use achilles_core::workspace_hooks::StorageQuotaContributor;
use achilles_workspace::WorkspaceHooksBuilder;
use achilles_workspace::storage::Contributors;
use sqlx::PgConnection;

/// The quota contributors boot registers: CRDT snapshots/pins and Work item images.
pub(crate) fn boot_contributors() -> Vec<Arc<dyn StorageQuotaContributor<PgConnection>>> {
    vec![
        Arc::new(achilles_crdt::CrdtQuotaContributor),
        Arc::new(achilles_tasks::WorkQuotaContributor),
    ]
}

/// The slice the guards judge with, and `builder` with the same instances registered on it.
pub(crate) fn wire(
    list: &[Arc<dyn StorageQuotaContributor<PgConnection>>],
    builder: WorkspaceHooksBuilder,
) -> (Contributors, WorkspaceHooksBuilder) {
    let builder = list.iter().fold(builder, |builder, contributor| {
        builder.with_quota_contributor(Arc::clone(contributor))
    });
    (Arc::from(list), builder)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use achilles_core::workspace_hooks::{BoxFuture, StorageHookError};
    use achilles_workspace::WorkspaceHooks;
    use uuid::Uuid;

    use super::*;

    struct Fixed(u64);

    impl StorageQuotaContributor<PgConnection> for Fixed {
        fn name(&self) -> &'static str {
            "fixed"
        }

        fn used_bytes<'a>(
            &'a self,
            _conn: &'a mut PgConnection,
            _org_id: Uuid,
        ) -> BoxFuture<'a, Result<u64, StorageHookError>> {
            Box::pin(async move { Ok(self.0) })
        }
    }

    #[test]
    fn the_guard_slice_and_the_hooks_hold_the_same_contributors_in_order() {
        let list: Vec<Arc<dyn StorageQuotaContributor<PgConnection>>> =
            vec![Arc::new(Fixed(1)), Arc::new(Fixed(2))];
        let (guards, builder) = wire(&list, WorkspaceHooks::builder());
        let hooks = builder.build().unwrap();

        assert_eq!(guards.len(), list.len());
        assert_eq!(hooks.quota_contributors().len(), list.len());
        for ((guard, hook), original) in guards.iter().zip(hooks.quota_contributors()).zip(&list) {
            assert!(Arc::ptr_eq(guard, original));
            assert!(Arc::ptr_eq(hook, original));
        }
    }
}
