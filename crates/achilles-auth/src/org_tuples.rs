//! The org membership tuples one `org_members` role writes on `org:<org_id>`.
//!
//! One pure function, so the invite path and contacts (deactivate, reactivate, backfill) can
//! never disagree about which tuples a role owns.

use achilles_perm::{
    ObjectRef, ObjectType, PermError, Relation, Subject, SubjectType, Tuple, TupleSubject,
};
use uuid::Uuid;

use crate::model::OrgRole;

/// The tuples `org:<org_id>#member|admin|owner@user:<user_id>` for one membership role:
/// owner writes `member` and `owner`, admin writes `member` and `admin`, member writes
/// `member`, and guest writes nothing.
pub fn org_role_tuples(
    org_id: Uuid,
    user_id: Uuid,
    role: OrgRole,
) -> Result<Vec<Tuple>, PermError> {
    let relations: &[&str] = match role {
        OrgRole::Owner => &["member", "owner"],
        OrgRole::Admin => &["member", "admin"],
        OrgRole::Member => &["member"],
        OrgRole::Guest => &[],
    };
    if relations.is_empty() {
        return Ok(Vec::new());
    }
    let object = ObjectRef::new(ObjectType::new("org")?, org_id)?;
    let subject = TupleSubject::Subject(Subject::new(SubjectType::User, user_id)?);
    let mut tuples = Vec::with_capacity(relations.len());
    for relation in relations {
        tuples.push(Tuple {
            object: object.clone(),
            relation: Relation::new(relation)?,
            subject: subject.clone(),
        });
    }
    Ok(tuples)
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "tests"
)]
mod tests {
    use super::*;

    fn relations(tuples: &[Tuple]) -> Vec<&str> {
        tuples.iter().map(|t| t.relation.as_str()).collect()
    }

    #[test]
    fn owner_admin_member_guest_mapping() {
        let org = Uuid::now_v7();
        let user = Uuid::now_v7();
        assert_eq!(
            relations(&org_role_tuples(org, user, OrgRole::Owner).unwrap()),
            ["member", "owner"]
        );
        assert_eq!(
            relations(&org_role_tuples(org, user, OrgRole::Admin).unwrap()),
            ["member", "admin"]
        );
        assert_eq!(
            relations(&org_role_tuples(org, user, OrgRole::Member).unwrap()),
            ["member"]
        );
        assert!(
            org_role_tuples(org, user, OrgRole::Guest)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn tuples_name_the_org_and_the_user() {
        let org = Uuid::now_v7();
        let user = Uuid::now_v7();
        let tuples = org_role_tuples(org, user, OrgRole::Member).unwrap();
        assert_eq!(tuples.len(), 1);
        assert_eq!(tuples[0].object.object_type().as_str(), "org");
        assert_eq!(tuples[0].object.id(), org);
        assert_eq!(tuples[0].subject.to_string(), format!("user:{user}"));
    }

    #[test]
    fn nil_ids_are_rejected() {
        assert!(org_role_tuples(Uuid::nil(), Uuid::now_v7(), OrgRole::Member).is_err());
        assert!(org_role_tuples(Uuid::now_v7(), Uuid::nil(), OrgRole::Member).is_err());
    }
}
