#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! A store that cannot answer never allows. No database needed: the pool points at a closed port.
//! Written by the lead before the build; do not edit to make a test pass.

use std::time::Duration;

use achilles_perm::{
    ObjectRef, ObjectType, OrgId, PermError, PermissionService, PgPermissionService, Relation,
    Subject, SubjectType, require,
};
use sqlx::postgres::PgPoolOptions;
use uuid::Uuid;

async fn unreachable_service() -> PgPermissionService {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_millis(300))
        .connect_lazy(&format!("postgres://u:p@127.0.0.1:{port}/db"))
        .unwrap();
    PgPermissionService::new(pool)
}

#[tokio::test]
async fn storage_errors_are_errors_never_allow() {
    let svc = unreachable_service().await;
    let org = OrgId::new(Uuid::from_u128(1)).unwrap();
    let doc = ObjectRef::new(ObjectType::new("doc").unwrap(), Uuid::from_u128(2)).unwrap();
    let viewer = Relation::new("viewer").unwrap();
    for kind in SubjectType::ALL {
        let who = Subject::new(kind, Uuid::from_u128(3)).unwrap();
        let checked = svc.check(org, &who, &viewer, &doc).await;
        assert!(
            matches!(checked, Err(PermError::Storage { .. })),
            "{kind:?} check: {checked:?}"
        );
        let listed = svc
            .list_objects(org, &who, &viewer, doc.object_type())
            .await;
        assert!(
            matches!(listed, Err(PermError::Storage { .. })),
            "{kind:?} list_objects: {listed:?}"
        );
        let required = require(&svc, org, &who, &viewer, &doc).await;
        assert!(
            matches!(required, Err(PermError::Storage { .. })),
            "{kind:?} require: {required:?}"
        );
    }
}
