//! Database queries, pair locks, and row mapping for external contacts.

use achilles_auth::OrgRole;
use uuid::Uuid;

use super::{
    AUDIT_OBJECT_TYPE, ContactDirection, ContactStatus, ExternalContact, ExternalContactPerson,
};
use crate::caller::Caller;
use crate::error::ContactsError;
use crate::members::{
    MembershipStatus, find as find_membership, find_for_update as find_membership_for_update,
};

macro_rules! select_contact_join {
    () => {
        "SELECT cc.id, \
                cc.direction, \
                cc.status, \
                cc.contact_email, \
                cc.contact_user_id, \
                cu.display_name, \
                COALESCE(cue.email, cc.contact_email), \
                co.name, \
                to_char(cc.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                to_char(cc.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM contact_connections cc \
         LEFT JOIN users cu ON cu.id = cc.contact_user_id \
         LEFT JOIN user_emails cue ON cue.user_id = cc.contact_user_id AND cue.is_primary \
         LEFT JOIN organizations co ON co.id = cc.contact_org_id"
    };
}
pub(super) use select_contact_join;

pub(super) type ContactJoinRow = (
    Uuid,
    String,
    String,
    String,
    Option<Uuid>,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    String,
);

pub(super) struct ExistingContactRow {
    pub(super) id: Uuid,
    pub(super) contact_user_id: Option<Uuid>,
    pub(super) contact_org_id: Option<Uuid>,
    pub(super) direction: ContactDirection,
    pub(super) status: ContactStatus,
}

pub(super) async fn require_active_non_guest(
    conn: &mut sqlx::PgConnection,
    caller: &Caller,
) -> Result<(), ContactsError> {
    let Some(membership) = find_membership(&mut *conn, caller.org_id, caller.user_id).await? else {
        return Err(ContactsError::Unauthenticated);
    };
    if membership.status != MembershipStatus::Active {
        return Err(ContactsError::Unauthenticated);
    }
    if membership.role == OrgRole::Guest {
        return Err(ContactsError::PermissionDenied);
    }
    Ok(())
}

pub(super) async fn require_active_non_guest_for_update(
    conn: &mut sqlx::PgConnection,
    caller: &Caller,
) -> Result<(), ContactsError> {
    let Some(membership) =
        find_membership_for_update(&mut *conn, caller.org_id, caller.user_id).await?
    else {
        return Err(ContactsError::Unauthenticated);
    };
    if membership.status != MembershipStatus::Active {
        return Err(ContactsError::Unauthenticated);
    }
    if membership.role == OrgRole::Guest {
        return Err(ContactsError::PermissionDenied);
    }
    Ok(())
}

pub(super) async fn acquire_pair_lock(
    conn: &mut sqlx::PgConnection,
    user_a: Uuid,
    user_b: Uuid,
) -> Result<(), ContactsError> {
    sqlx::query(
        "SELECT pg_advisory_xact_lock(\
             hashtextextended('contact:' || least($1, $2)::text || ':' || greatest($1, $2)::text, 0)\
         )",
    )
    .bind(user_a)
    .bind(user_b)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Reads the row without a lock to learn `contact_user_id`, takes the pair lock when set, then
/// re-reads the row `FOR UPDATE` under the lock (plan Concurrency).
pub(super) async fn lock_row_with_pair_lock(
    conn: &mut sqlx::PgConnection,
    caller: &Caller,
    id: Uuid,
) -> Result<ExistingContactRow, ContactsError> {
    let initial = sqlx::query_scalar::<_, Option<Uuid>>(
        "SELECT contact_user_id FROM contact_connections \
         WHERE id = $1 AND org_id = $2 AND user_id = $3",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(caller.user_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(contact_user_id) = initial else {
        return Err(ContactsError::NotFound);
    };

    if let Some(other_user_id) = contact_user_id {
        acquire_pair_lock(&mut *conn, caller.user_id, other_user_id).await?;
    }

    let row = sqlx::query_as::<_, (Uuid, Option<Uuid>, Option<Uuid>, String, String)>(
        "SELECT id, contact_user_id, contact_org_id, direction, status \
         FROM contact_connections \
         WHERE id = $1 AND org_id = $2 AND user_id = $3 \
         FOR UPDATE",
    )
    .bind(id)
    .bind(caller.org_id)
    .bind(caller.user_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Err(ContactsError::NotFound);
    };

    parse_existing_row(row)
}

pub(super) async fn find_existing_for_request(
    conn: &mut sqlx::PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    normalized_email: &str,
    target_user_id: Option<Uuid>,
) -> Result<Option<ExistingContactRow>, ContactsError> {
    let row = sqlx::query_as::<_, (Uuid, Option<Uuid>, Option<Uuid>, String, String)>(
        "SELECT id, contact_user_id, contact_org_id, direction, status \
         FROM contact_connections \
         WHERE org_id = $1 AND user_id = $2 \
           AND (contact_email_normalized = $3 OR ($4::uuid IS NOT NULL AND contact_user_id = $4)) \
         ORDER BY CASE WHEN contact_email_normalized = $3 THEN 0 ELSE 1 END \
         LIMIT 1 \
         FOR UPDATE",
    )
    .bind(org_id)
    .bind(user_id)
    .bind(normalized_email)
    .bind(target_user_id)
    .fetch_optional(&mut *conn)
    .await?;

    row.map(parse_existing_row).transpose()
}

fn parse_existing_row(
    (id, contact_user_id, contact_org_id, direction, status): (
        Uuid,
        Option<Uuid>,
        Option<Uuid>,
        String,
        String,
    ),
) -> Result<ExistingContactRow, ContactsError> {
    let direction = ContactDirection::parse(&direction).ok_or_else(|| {
        ContactsError::Database(sqlx::Error::Decode(Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "unknown contact direction",
        ))))
    })?;
    let status = ContactStatus::parse(&status).ok_or_else(|| {
        ContactsError::Database(sqlx::Error::Decode(Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "unknown contact status",
        ))))
    })?;
    Ok(ExistingContactRow {
        id,
        contact_user_id,
        contact_org_id,
        direction,
        status,
    })
}

pub(super) async fn find_eligible_recipient_org(
    conn: &mut sqlx::PgConnection,
    caller_org_id: Uuid,
    caller_user_id: Uuid,
    recipient_user_id: Uuid,
) -> Result<Option<Uuid>, ContactsError> {
    let oldest = sqlx::query_as::<_, (Uuid, String)>(
        "SELECT om.org_id, om.role \
         FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         WHERE om.user_id = $1 \
           AND u.status = 'active' \
           AND om.deactivated_at IS NULL \
         ORDER BY om.created_at ASC, om.org_id ASC \
         LIMIT 1",
    )
    .bind(recipient_user_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some((recipient_org_id, role)) = oldest else {
        return Ok(None);
    };
    if role == "guest" || recipient_org_id == caller_org_id {
        return Ok(None);
    }

    let has_non_shadow = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(\
             SELECT 1 FROM contact_connections \
             WHERE user_id = $1 AND contact_user_id = $2\
         )",
    )
    .bind(recipient_user_id)
    .bind(caller_user_id)
    .fetch_one(&mut *conn)
    .await?;

    if has_non_shadow {
        Ok(None)
    } else {
        Ok(Some(recipient_org_id))
    }
}

pub(super) async fn insert_recipient_incoming_row(
    conn: &mut sqlx::PgConnection,
    caller: &Caller,
    recipient_user_id: Uuid,
    recipient_org_id: Uuid,
) -> Result<(), ContactsError> {
    let (caller_email, caller_email_normalized) = sqlx::query_as::<_, (String, String)>(
        "SELECT email, email_normalized FROM user_emails WHERE user_id = $1 AND is_primary",
    )
    .bind(caller.user_id)
    .fetch_one(&mut *conn)
    .await?;

    // Behaviour 30: replace any shadow row the recipient already holds for the caller's address.
    sqlx::query(
        "DELETE FROM contact_connections \
         WHERE org_id = $1 \
           AND user_id = $2 \
           AND contact_user_id IS NULL \
           AND contact_email_normalized IN ( \
               SELECT email_normalized FROM user_emails WHERE user_id = $3 \
           ) \
           AND (contact_user_id IS NULL OR status = 'blocked')",
    )
    .bind(recipient_org_id)
    .bind(recipient_user_id)
    .bind(caller.user_id)
    .execute(&mut *conn)
    .await?;

    let incoming_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO contact_connections \
         (id, org_id, user_id, contact_user_id, contact_org_id, contact_email, \
          contact_email_normalized, direction, status, created_at, updated_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'incoming', 'pending', now(), now())",
    )
    .bind(incoming_id)
    .bind(recipient_org_id)
    .bind(recipient_user_id)
    .bind(caller.user_id)
    .bind(caller.org_id)
    .bind(caller_email)
    .bind(caller_email_normalized)
    .execute(&mut *conn)
    .await?;

    Ok(())
}

pub(super) async fn accept_pair_in_tx(
    caller: &Caller,
    conn: &mut sqlx::PgConnection,
    row_id: Uuid,
    other_user_id: Uuid,
    other_org_id: Uuid,
) -> Result<ExternalContact, ContactsError> {
    let Some(other_membership) = find_membership(&mut *conn, other_org_id, other_user_id).await?
    else {
        return Err(ContactsError::Conflict(
            "This contact request can no longer be accepted.",
        ));
    };
    if other_membership.status != MembershipStatus::Active
        || other_membership.role == OrgRole::Guest
    {
        return Err(ContactsError::Conflict(
            "This contact request can no longer be accepted.",
        ));
    }

    let other_updated = sqlx::query_scalar::<_, Uuid>(
        "UPDATE contact_connections \
         SET status = 'accepted', updated_at = now() \
         WHERE org_id = $1 \
           AND user_id = $2 \
           AND contact_user_id = $3 \
           AND contact_org_id = $4 \
           AND direction = 'outgoing' \
           AND status = 'pending' \
         RETURNING id",
    )
    .bind(other_org_id)
    .bind(other_user_id)
    .bind(caller.user_id)
    .bind(caller.org_id)
    .fetch_optional(&mut *conn)
    .await?;

    if other_updated.is_none() {
        return Err(ContactsError::Conflict(
            "This contact request can no longer be accepted.",
        ));
    }

    sqlx::query(
        "UPDATE contact_connections \
         SET status = 'accepted', updated_at = now() \
         WHERE id = $1 AND org_id = $2 AND user_id = $3",
    )
    .bind(row_id)
    .bind(caller.org_id)
    .bind(caller.user_id)
    .execute(&mut *conn)
    .await?;

    caller
        .audit(
            &mut *conn,
            "contact.accepted",
            AUDIT_OBJECT_TYPE,
            row_id,
            serde_json::json!({
                "contactUserId": other_user_id.to_string(),
                "contactOrgId": other_org_id.to_string(),
            }),
        )
        .await?;

    fetch_contact_by_id(&mut *conn, caller.org_id, caller.user_id, row_id).await
}

pub(super) async fn delete_counterpart_in_tx(
    conn: &mut sqlx::PgConnection,
    caller: &Caller,
    other_user_id: Uuid,
    other_org_id: Uuid,
) -> Result<(), ContactsError> {
    sqlx::query(
        "DELETE FROM contact_connections \
         WHERE org_id = $1 \
           AND user_id = $2 \
           AND contact_user_id = $3 \
           AND contact_org_id = $4 \
           AND status IN ('pending', 'accepted')",
    )
    .bind(other_org_id)
    .bind(other_user_id)
    .bind(caller.user_id)
    .bind(caller.org_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

pub(super) async fn fetch_contact_by_id(
    conn: &mut sqlx::PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    id: Uuid,
) -> Result<ExternalContact, ContactsError> {
    let row = sqlx::query_as::<_, ContactJoinRow>(concat!(
        select_contact_join!(),
        " WHERE cc.id = $1 AND cc.org_id = $2 AND cc.user_id = $3"
    ))
    .bind(id)
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await?;

    match row {
        Some(row) => from_join_row(row),
        None => Err(ContactsError::NotFound),
    }
}

pub(super) fn from_join_row(
    (
        id,
        direction_raw,
        status_raw,
        email,
        contact_user_id,
        display_name,
        contact_primary_email,
        organization_name,
        created_at,
        updated_at,
    ): ContactJoinRow,
) -> Result<ExternalContact, ContactsError> {
    let direction = ContactDirection::parse(&direction_raw).ok_or_else(|| {
        ContactsError::Database(sqlx::Error::Decode(Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "unknown contact direction",
        ))))
    })?;
    let status = ContactStatus::parse(&status_raw).ok_or_else(|| {
        ContactsError::Database(sqlx::Error::Decode(Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "unknown contact status",
        ))))
    })?;

    // Outgoing pending rows always hide the target's identity so eligible, ineligible, and
    // unknown requests return the exact same shape.
    let contact = match (
        direction,
        status,
        contact_user_id,
        display_name,
        contact_primary_email,
        organization_name,
    ) {
        (ContactDirection::Outgoing, ContactStatus::Pending, _, _, _, _) => None,
        (_, _, Some(user_id), Some(display_name), Some(contact_email), Some(organization_name)) => {
            Some(ExternalContactPerson {
                user_id,
                display_name,
                email: contact_email,
                organization_name,
            })
        }
        _ => None,
    };

    Ok(ExternalContact {
        id,
        direction,
        status,
        email,
        contact,
        created_at,
        updated_at,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    fn join_row(direction: &str, status: &str, contact_user_id: Option<Uuid>) -> ExternalContact {
        from_join_row((
            Uuid::now_v7(),
            direction.to_owned(),
            status.to_owned(),
            "Target@Example.TEST".to_owned(),
            contact_user_id,
            contact_user_id.map(|_| "Target Person".to_owned()),
            Some("target@example.test".to_owned()),
            contact_user_id.map(|_| "Other Org".to_owned()),
            "2026-12-03T08:30:00.000Z".to_owned(),
            "2026-12-03T08:30:00.000Z".to_owned(),
        ))
        .unwrap()
    }

    #[test]
    fn outgoing_pending_hides_contact_identity_even_when_target_user_is_present() {
        let real_outgoing = join_row("outgoing", "pending", Some(Uuid::now_v7()));
        let shadow_outgoing = join_row("outgoing", "pending", None);
        assert_eq!(real_outgoing.contact, None);
        assert_eq!(shadow_outgoing.contact, None);
        assert_eq!(real_outgoing.email, "Target@Example.TEST");
        assert_eq!(shadow_outgoing.email, "Target@Example.TEST");

        let incoming = join_row("incoming", "pending", Some(Uuid::now_v7()));
        assert!(incoming.contact.is_some());
        assert_eq!(incoming.contact.unwrap().email, "target@example.test");

        let accepted_out = join_row("outgoing", "accepted", Some(Uuid::now_v7()));
        assert!(accepted_out.contact.is_some());

        let blocked_in = join_row("incoming", "blocked", Some(Uuid::now_v7()));
        assert!(blocked_in.contact.is_some());
    }
}
