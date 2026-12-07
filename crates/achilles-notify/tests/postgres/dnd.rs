use std::collections::HashSet;

use achilles_notify::dnd_active_user_ids;
use uuid::Uuid;

use super::{Fixture, create_member};

#[tokio::test]
async fn dnd_active_user_ids_filters_enabled_ended_and_absent() {
    let f = Fixture::new().await;
    let enabled_forever = create_member(&f.db.pool, f.org_id, "member", "Enabled").await;
    let enabled_future = create_member(&f.db.pool, f.org_id, "member", "Future").await;
    let ended = create_member(&f.db.pool, f.org_id, "member", "Ended").await;
    let disabled = create_member(&f.db.pool, f.org_id, "member", "Disabled").await;
    let absent = create_member(&f.db.pool, f.org_id, "member", "Absent").await;

    sqlx::query(
        "INSERT INTO notification_settings (id, org_id, user_id, is_dnd_enabled, dnd_ends_at) \
         VALUES \
         ($1, $2, $3, true, NULL), \
         ($4, $2, $5, true, now() + interval '1 hour'), \
         ($6, $2, $7, true, now() - interval '1 hour'), \
         ($8, $2, $9, false, NULL)",
    )
    .bind(Uuid::now_v7())
    .bind(f.org_id)
    .bind(enabled_forever)
    .bind(Uuid::now_v7())
    .bind(enabled_future)
    .bind(Uuid::now_v7())
    .bind(ended)
    .bind(Uuid::now_v7())
    .bind(disabled)
    .execute(&f.db.pool)
    .await
    .unwrap();

    let mut conn = f.db.pool.acquire().await.unwrap();
    let empty = dnd_active_user_ids(&mut conn, f.org_id, &[]).await.unwrap();
    assert!(empty.is_empty());

    let query_ids = [enabled_forever, enabled_future, ended, disabled, absent];
    let active = dnd_active_user_ids(&mut conn, f.org_id, &query_ids)
        .await
        .unwrap();
    assert_eq!(active, HashSet::from([enabled_forever, enabled_future]));

    // Another org's settings do not leak across org boundaries.
    let other_org = Uuid::now_v7();
    let cross_org = dnd_active_user_ids(&mut conn, other_org, &query_ids)
        .await
        .unwrap();
    assert!(cross_org.is_empty());

    drop(conn);
    f.finish().await;
}
