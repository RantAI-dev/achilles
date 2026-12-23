//! Pure functions from Space and asset rows to permission tuples, and the tuple diff every
//! Space write applies.

use achilles_perm::{
    ObjectRef, ObjectType, Relation, Subject, SubjectType, Tuple, TupleSubject, Userset,
};
use uuid::Uuid;

use crate::assets::grants::{AssetRole, GrantSubject};
use crate::spaces::{DefaultAccess, SpaceMemberRole, SpaceState, SpaceVisibility};

// The names below are compile-time constants of the permission model, so a constructor failure
// (a nil id, say) can only mean the input id was invalid; the helpers drop that one tuple, which
// denies by omission instead of failing the whole write.

fn obj_ref(kind: &str, id: Uuid) -> Option<ObjectRef> {
    ObjectRef::new(ObjectType::new(kind).ok()?, id).ok()
}

fn relation(name: &str) -> Option<Relation> {
    Relation::new(name).ok()
}

fn userset_tuple(
    object: &ObjectRef,
    name: &str,
    kind: &str,
    id: Uuid,
    subject_relation: &str,
) -> Option<Tuple> {
    Some(Tuple {
        object: object.clone(),
        relation: relation(name)?,
        subject: TupleSubject::Userset(Userset {
            object: obj_ref(kind, id)?,
            relation: relation(subject_relation)?,
        }),
    })
}

fn principal_tuple(object: &ObjectRef, name: &str, subject: &Subject) -> Option<Tuple> {
    Some(Tuple {
        object: object.clone(),
        relation: relation(name)?,
        subject: TupleSubject::Subject(*subject),
    })
}

fn user_tuple(object: &ObjectRef, name: &str, user_id: Uuid) -> Option<Tuple> {
    principal_tuple(
        object,
        name,
        &Subject::new(SubjectType::User, user_id).ok()?,
    )
}

fn add(tuples: &mut Vec<Tuple>, tuple: Option<Tuple>) {
    if let Some(tuple) = tuple {
        tuples.push(tuple);
    }
}

/// The full tuple set of one Space: the ladder, the member source and the implicit
/// managers for its visibility, and one manager tuple per `manager` member row.
pub fn space_tuples(state: &SpaceState) -> Vec<Tuple> {
    let Some(space) = obj_ref("space", state.space_id) else {
        return Vec::new();
    };
    let mut tuples = Vec::new();
    add(
        &mut tuples,
        userset_tuple(&space, "editor", "space", state.space_id, "manager"),
    );
    add(
        &mut tuples,
        userset_tuple(&space, "commenter", "space", state.space_id, "editor"),
    );
    add(
        &mut tuples,
        userset_tuple(&space, "viewer", "space", state.space_id, "commenter"),
    );
    add(
        &mut tuples,
        userset_tuple(&space, "viewer", "space", state.space_id, "member"),
    );
    if state.default_access == DefaultAccess::Edit {
        add(
            &mut tuples,
            userset_tuple(&space, "editor", "space", state.space_id, "member"),
        );
    }
    match state.visibility {
        SpaceVisibility::Company => {
            add(
                &mut tuples,
                userset_tuple(&space, "member", "org", state.org_id, "member"),
            );
            add(
                &mut tuples,
                userset_tuple(&space, "manager", "org", state.org_id, "admin"),
            );
            add(
                &mut tuples,
                userset_tuple(&space, "manager", "org", state.org_id, "owner"),
            );
        }
        SpaceVisibility::Team => {
            if let Some(team_id) = state.team_id {
                add(
                    &mut tuples,
                    userset_tuple(&space, "member", "team", team_id, "member"),
                );
                add(
                    &mut tuples,
                    userset_tuple(&space, "manager", "team", team_id, "lead"),
                );
            }
            add(
                &mut tuples,
                userset_tuple(&space, "manager", "org", state.org_id, "admin"),
            );
            add(
                &mut tuples,
                userset_tuple(&space, "manager", "org", state.org_id, "owner"),
            );
        }
        SpaceVisibility::Private => {
            for member in &state.members {
                if member.role == SpaceMemberRole::Member {
                    add(&mut tuples, user_tuple(&space, "member", member.user_id));
                    if member.org_admin {
                        add(&mut tuples, user_tuple(&space, "manager", member.user_id));
                    }
                }
            }
        }
    }
    for member in &state.members {
        if member.role == SpaceMemberRole::Manager {
            add(&mut tuples, user_tuple(&space, "manager", member.user_id));
        }
    }
    tuples
}

/// The owner's tuples on one asset: four relations in My Drive (`owner`, `editor`,
/// `commenter`, `viewer`), three in a Space plus the `parent` tuple.
pub fn asset_owner_tuples(
    _org_id: Uuid,
    asset_id: Uuid,
    owner: &Subject,
    space_id: Option<Uuid>,
) -> Vec<Tuple> {
    let Some(asset) = obj_ref("asset", asset_id) else {
        return Vec::new();
    };
    let mut tuples = Vec::new();
    // The owner's `editor` tuple exists only in My Drive: in a Space, editing comes from
    // the Space through the `parent` tuple. A guest owner in a Space holds only `owner`:
    // viewer and commenter come through the Space, so losing Space access ends access
    // to the guest's own Space assets (a duplicate copy included).
    let relations: &[&str] = if space_id.is_some() {
        if owner.is_guest() {
            &["owner"]
        } else {
            &["owner", "commenter", "viewer"]
        }
    } else {
        &["owner", "editor", "commenter", "viewer"]
    };
    for name in relations {
        add(&mut tuples, principal_tuple(&asset, name, owner));
    }
    if let Some(space_id) = space_id
        && let (Some(space), Some(parent)) = (obj_ref("space", space_id), relation("parent"))
    {
        tuples.push(Tuple {
            object: asset,
            relation: parent,
            subject: TupleSubject::Object(space),
        });
    }
    tuples
}

/// The relations a grant of `role` gives. Permission relations do not imply each other, so a
/// grant writes every relation its role gives, `editor` included `commenter` and `viewer`.
const fn role_relations(role: AssetRole) -> &'static [&'static str] {
    match role {
        AssetRole::Editor => &["editor", "commenter", "viewer"],
        AssetRole::Commenter => &["commenter", "viewer"],
        AssetRole::Viewer => &["viewer"],
    }
}

/// The tuples of one direct grant. A `user` or `guest` subject gets the explicit relation set
/// of the role. A `group`, `team` or `conversation` subject gets the same set as usersets
/// `<kind>:<id>#member`, so a group editor also passes `viewer` and `commenter` checks (W4-2b, decision 1).
pub fn grant_tuples(
    _org_id: Uuid,
    asset_id: Uuid,
    subject: &GrantSubject,
    role: AssetRole,
) -> Vec<Tuple> {
    let Some(asset) = obj_ref("asset", asset_id) else {
        return Vec::new();
    };
    let mut tuples = Vec::new();
    match *subject {
        GrantSubject::User(_) | GrantSubject::Guest(_) => {
            let Some(principal) = subject.principal() else {
                return Vec::new();
            };
            // A guest principal never expands usersets, so the grant names the principal itself.
            for name in role_relations(role) {
                add(&mut tuples, principal_tuple(&asset, name, &principal));
            }
        }
        GrantSubject::Group(id) => {
            for name in role_relations(role) {
                add(
                    &mut tuples,
                    userset_tuple(&asset, name, "group", id, "member"),
                );
            }
        }
        GrantSubject::Team(id) => {
            for name in role_relations(role) {
                add(
                    &mut tuples,
                    userset_tuple(&asset, name, "team", id, "member"),
                );
            }
        }
        GrantSubject::Conversation(id) => {
            for name in role_relations(role) {
                add(
                    &mut tuples,
                    userset_tuple(&asset, name, "conversation", id, "member"),
                );
            }
        }
    }
    tuples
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
