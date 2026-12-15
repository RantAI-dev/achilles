//! Pure functions from Space and asset rows to permission tuples, and the tuple diff every
//! Space write applies.

#![expect(
    clippy::todo,
    unused_variables,
    reason = "bodies land in slice B and C"
)]

use achilles_perm::{Subject, Tuple};
use uuid::Uuid;

use crate::assets::grants::{AssetRole, GrantSubject};
use crate::spaces::SpaceState;

/// The full tuple set of one Space: the ladder, the member source and the implicit
/// managers for its visibility, and one manager tuple per `manager` member row.
pub fn space_tuples(state: &SpaceState) -> Vec<Tuple> {
    todo!()
}

/// The owner's tuples on one asset: four relations in My Drive (`owner`, `editor`,
/// `commenter`, `viewer`), three in a Space plus the `parent` tuple.
pub fn asset_owner_tuples(
    org_id: Uuid,
    asset_id: Uuid,
    owner: &Subject,
    space_id: Option<Uuid>,
) -> Vec<Tuple> {
    todo!()
}

/// The tuples of one direct grant: the explicit relation set for a `user`/`guest` subject,
/// or one userset tuple for a `group`/`team` subject.
pub fn grant_tuples(
    org_id: Uuid,
    asset_id: Uuid,
    subject: &GrantSubject,
    role: AssetRole,
) -> Vec<Tuple> {
    todo!()
}

/// `(new - old, old - new)`, each side in first-seen order without duplicates: what a
/// Space or grant write inserts and deletes.
#[must_use]
pub fn diff(old: &[Tuple], new: &[Tuple]) -> (Vec<Tuple>, Vec<Tuple>) {
    let to_write = new
        .iter()
        .filter(|tuple| !old.contains(tuple))
        .cloned()
        .collect::<Vec<_>>();
    let mut to_write_unique: Vec<Tuple> = Vec::new();
    for tuple in to_write {
        if !to_write_unique.contains(&tuple) {
            to_write_unique.push(tuple);
        }
    }
    let mut to_delete: Vec<Tuple> = Vec::new();
    for tuple in old {
        if !new.contains(tuple) && !to_delete.contains(tuple) {
            to_delete.push(tuple.clone());
        }
    }
    (to_write_unique, to_delete)
}
