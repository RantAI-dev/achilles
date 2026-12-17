//! Which principals a grant may name for this caller, built in this one function so
//! later rows extend grants without touching call sites.

use achilles_perm::{ObjectType, Relation};
use sqlx::PgConnection;

use crate::assets::grants::GrantSubject;
use crate::caller::WorkspaceContext;
use crate::error::WorkspaceError;

/// The principals a grant may name for the caller, each as `(subject_type, subject_id)`:
/// the caller (`user`, or `guest`), then every group the caller is a member of (W4-2b).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Principals {
    pub items: Vec<GrantSubject>,
}

/// Builds the caller's principals for `ctx`, listing group memberships on `conn`. Group
/// membership comes from perm, so the answer matches `check`. A guest gets no group
/// principal: a group grant never reaches a guest.
pub async fn principals(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
) -> Result<Principals, WorkspaceError> {
    let caller = ctx.caller;
    if caller.is_guest() {
        return Ok(Principals {
            items: vec![GrantSubject::Guest(caller.user_id)],
        });
    }
    let mut items = vec![GrantSubject::User(caller.user_id)];
    let groups = ctx
        .perm
        .list_objects_shallow_on(
            conn,
            caller.org()?,
            &caller.subject()?,
            &Relation::new("member")?,
            &ObjectType::new("group")?,
        )
        .await?;
    items.extend(groups.into_iter().map(GrantSubject::Group));
    Ok(Principals { items })
}
