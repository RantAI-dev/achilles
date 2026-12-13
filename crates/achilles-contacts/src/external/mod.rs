//! External contacts between members of different orgs: request, accept, block, remove (W1-4 plan behaviours 24 to 35).

mod queries;

use std::sync::Arc;

use achilles_auth::{ContactPairHook, NoopContactPairHook};
use achilles_core::error::FieldError;
use sqlx::PgPool;
use uuid::Uuid;

use crate::caller::Caller;
use crate::error::ContactsError;
use crate::members::{MembershipStatus, find as find_membership};
use crate::page::{Page, PageRequest};

use self::queries::{
    ContactJoinRow, ExistingContactRow, accept_pair_in_tx, acquire_pair_lock,
    delete_counterpart_in_tx, fetch_contact_by_id, find_eligible_recipient_org,
    find_existing_for_request, from_join_row, insert_recipient_incoming_row,
    lock_row_with_pair_lock, require_active_non_guest, require_active_non_guest_for_update,
    select_contact_join,
};

/// Maximum number of outgoing pending external contact requests a user may hold at once (behaviour 27).
pub const MAX_OUTGOING_PENDING: i64 = 100;

pub(super) const AUDIT_OBJECT_TYPE: &str = "contact_connection";

/// Validated external contact identifier parsed from a request path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContactId(Uuid);

impl ContactId {
    /// Parses a UUID path parameter, returning a 400 field error on `field` if malformed.
    pub fn parse(field: &str, raw: &str) -> Result<Self, ContactsError> {
        Uuid::parse_str(raw)
            .map(Self)
            .map_err(|_| ContactsError::field(field, "invalid", "Use a valid identifier."))
    }

    #[must_use]
    pub const fn as_uuid(self) -> Uuid {
        self.0
    }
}

impl From<Uuid> for ContactId {
    fn from(id: Uuid) -> Self {
        Self(id)
    }
}

/// Direction of an external contact row from the row owner's perspective.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContactDirection {
    Incoming,
    Outgoing,
}

impl ContactDirection {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Incoming => "incoming",
            Self::Outgoing => "outgoing",
        }
    }

    /// Parses a direction string (`incoming` or `outgoing`).
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "incoming" => Some(Self::Incoming),
            "outgoing" => Some(Self::Outgoing),
            _ => None,
        }
    }
}

/// Lifecycle state of an external contact row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContactStatus {
    Pending,
    Accepted,
    Blocked,
}

impl ContactStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Accepted => "accepted",
            Self::Blocked => "blocked",
        }
    }

    /// Parses a status string (`pending`, `accepted`, or `blocked`).
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(Self::Pending),
            "accepted" => Some(Self::Accepted),
            "blocked" => Some(Self::Blocked),
            _ => None,
        }
    }
}

/// Identity details of the external person, hidden on outgoing pending rows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExternalContactPerson {
    pub user_id: Uuid,
    pub display_name: String,
    pub email: String,
    pub organization_name: String,
}

/// One external contact connection row belonging to the caller.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExternalContact {
    pub id: Uuid,
    pub direction: ContactDirection,
    pub status: ContactStatus,
    pub email: String,
    pub contact: Option<ExternalContactPerson>,
    pub created_at: String,
    pub updated_at: String,
}

/// Filter and pagination inputs for listing external contacts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ListExternalContactsQuery {
    pub page: PageRequest,
    pub status: Option<ContactStatus>,
    pub direction: Option<ContactDirection>,
}

/// Result of `POST /v1/contacts/external`: `202` for pending requests, `200` when an existing
/// incoming pending request was accepted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RequestOutcome {
    Created(ExternalContact),
    Accepted(ExternalContact),
}

/// Parses raw list query parameters (`limit`, `cursor`, `status`, `direction`) together, reporting
/// every invalid parameter at once.
pub fn parse_list_query(
    limit: Option<&str>,
    cursor: Option<&str>,
    status: Option<&str>,
    direction: Option<&str>,
) -> Result<ListExternalContactsQuery, ContactsError> {
    let mut errors = Vec::new();
    let page = match PageRequest::parse(limit, cursor) {
        Ok(page) => Some(page),
        Err(ContactsError::Invalid(page_errors)) => {
            errors.extend(page_errors);
            None
        }
        Err(other) => return Err(other),
    };

    let status = match status {
        None => None,
        Some(raw) => match ContactStatus::parse(raw) {
            Some(parsed) => Some(parsed),
            None => {
                errors.push(invalid_field(
                    "status",
                    "Use pending, accepted, or blocked.",
                ));
                None
            }
        },
    };

    let direction = match direction {
        None => None,
        Some(raw) => match ContactDirection::parse(raw) {
            Some(parsed) => Some(parsed),
            None => {
                errors.push(invalid_field("direction", "Use incoming or outgoing."));
                None
            }
        },
    };

    if !errors.is_empty() {
        return Err(ContactsError::Invalid(errors));
    }

    Ok(ListExternalContactsQuery {
        page: page.unwrap_or(PageRequest {
            limit: crate::page::DEFAULT_LIMIT,
            after: None,
        }),
        status,
        direction,
    })
}

/// Validates and normalizes an email address for an outgoing contact request.
pub fn validate_request_email(raw: &str) -> Result<(String, String), ContactsError> {
    let trimmed = raw.trim();
    let normalized = achilles_auth::email::normalize(trimmed);
    let trimmed_ok = !trimmed.is_empty()
        && trimmed.chars().count() <= achilles_auth::email::MAX_BYTES
        && !trimmed.chars().any(char::is_control);
    if !trimmed_ok || !achilles_auth::email::is_valid(&normalized) {
        return Err(ContactsError::field(
            "/email",
            "invalid",
            "Use a valid email address.",
        ));
    }
    Ok((trimmed.to_owned(), normalized))
}

/// Domain service for external contact connections.
#[derive(Clone)]
pub struct ExternalContactService {
    pool: PgPool,
    pair_hook: Arc<dyn ContactPairHook>,
}

impl std::fmt::Debug for ExternalContactService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ExternalContactService")
            .finish_non_exhaustive()
    }
}

impl ExternalContactService {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self {
            pool,
            pair_hook: Arc::new(NoopContactPairHook),
        }
    }

    /// Attaches a hook notified inside `block` and accepted `remove` transactions before commit.
    #[must_use]
    pub fn with_pair_hook(mut self, pair_hook: Arc<dyn ContactPairHook>) -> Self {
        self.pair_hook = pair_hook;
        self
    }

    /// Lists the caller's external contact rows, filtered by `status` and `direction` when given.
    pub async fn list(
        &self,
        caller: &Caller,
        query: ListExternalContactsQuery,
    ) -> Result<Page<ExternalContact>, ContactsError> {
        caller.require_not_guest()?;
        let rows = sqlx::query_as::<_, ContactJoinRow>(concat!(
            select_contact_join!(),
            " WHERE cc.org_id = $1 \
               AND cc.user_id = $2 \
               AND ($3::text IS NULL OR cc.status = $3) \
               AND ($4::text IS NULL OR cc.direction = $4) \
               AND ($5::uuid IS NULL OR cc.id > $5) \
             ORDER BY cc.id ASC \
             LIMIT $6"
        ))
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(query.status.map(ContactStatus::as_str))
        .bind(query.direction.map(ContactDirection::as_str))
        .bind(query.page.after)
        .bind(query.page.fetch_limit())
        .fetch_all(&self.pool)
        .await?;

        let items = rows
            .into_iter()
            .map(from_join_row)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Page::from_rows(query.page, items, |item| item.id))
    }

    /// Creates or idempotently repeats an outgoing external contact request, or accepts an
    /// existing incoming pending request from the same address.
    pub async fn request(
        &self,
        caller: &Caller,
        raw_email: &str,
    ) -> Result<RequestOutcome, ContactsError> {
        self.request_with_ids(caller, raw_email, Uuid::now_v7(), Uuid::now_v7())
            .await
    }

    /// Creates or idempotently repeats an outgoing external contact request with caller-supplied
    /// row ids.
    ///
    /// seed-dev only; HTTP handlers never call this.
    pub async fn request_with_ids(
        &self,
        caller: &Caller,
        raw_email: &str,
        outgoing_id: Uuid,
        incoming_id: Uuid,
    ) -> Result<RequestOutcome, ContactsError> {
        caller.require_not_guest()?;
        let (trimmed_email, normalized_email) = validate_request_email(raw_email)?;

        let mut tx = achilles_db::begin_request(&self.pool).await?;

        let target_user_id = sqlx::query_scalar::<_, Uuid>(
            "SELECT user_id FROM user_emails WHERE email_normalized = $1",
        )
        .bind(&normalized_email)
        .fetch_optional(&mut *tx)
        .await?;

        if target_user_id == Some(caller.user_id) {
            require_active_non_guest_for_update(&mut tx, caller).await?;
            return Err(ContactsError::field(
                "/email",
                "invalid",
                "You cannot add your own email address.",
            ));
        }

        // Take the pair lock before locking org_members FOR UPDATE so concurrent mutual requests
        // serialize on the pair lock instead of deadlocking between org_members FOR UPDATE and
        // contact_connections's foreign-key FOR KEY SHARE check.
        if let Some(other_user_id) = target_user_id {
            acquire_pair_lock(&mut tx, caller.user_id, other_user_id).await?;
        }

        require_active_non_guest_for_update(&mut tx, caller).await?;

        if let Some(other_user_id) = target_user_id
            && let Some(m) = find_membership(&mut *tx, caller.org_id, other_user_id).await?
            && m.status == MembershipStatus::Active
        {
            return Err(ContactsError::Conflict(
                "This person is already a member of your organization.",
            ));
        }

        if let Some(existing) = find_existing_for_request(
            &mut tx,
            caller.org_id,
            caller.user_id,
            &normalized_email,
            target_user_id,
        )
        .await?
        {
            return self
                .handle_existing_on_request(caller, tx, existing, target_user_id)
                .await;
        }

        let pending_count = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM contact_connections \
             WHERE org_id = $1 AND user_id = $2 AND direction = 'outgoing' AND status = 'pending'",
        )
        .bind(caller.org_id)
        .bind(caller.user_id)
        .fetch_one(&mut *tx)
        .await?;
        if pending_count >= MAX_OUTGOING_PENDING {
            return Err(ContactsError::Conflict(
                "You have reached the limit of pending outgoing contact requests.",
            ));
        }

        let eligible_org_id = match target_user_id {
            Some(recipient_user_id) => {
                find_eligible_recipient_org(
                    &mut tx,
                    caller.org_id,
                    caller.user_id,
                    recipient_user_id,
                )
                .await?
            }
            None => None,
        };

        let (contact_user_id, contact_org_id) = match (target_user_id, eligible_org_id) {
            (Some(uid), Some(oid)) => (Some(uid), Some(oid)),
            _ => (None, None),
        };

        sqlx::query(
            "INSERT INTO contact_connections \
             (id, org_id, user_id, contact_user_id, contact_org_id, contact_email, \
              contact_email_normalized, direction, status, created_at, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'outgoing', 'pending', now(), now())",
        )
        .bind(outgoing_id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(contact_user_id)
        .bind(contact_org_id)
        .bind(&trimmed_email)
        .bind(&normalized_email)
        .execute(&mut *tx)
        .await?;

        if let (Some(recipient_user_id), Some(recipient_org_id)) = (contact_user_id, contact_org_id)
        {
            insert_recipient_incoming_row(
                &mut tx,
                caller,
                recipient_user_id,
                recipient_org_id,
                incoming_id,
            )
            .await?;
        }

        caller
            .audit(
                &mut tx,
                "contact.requested",
                AUDIT_OBJECT_TYPE,
                outgoing_id,
                serde_json::json!({}),
            )
            .await?;

        let created =
            fetch_contact_by_id(&mut tx, caller.org_id, caller.user_id, outgoing_id).await?;
        tx.commit().await?;
        Ok(RequestOutcome::Created(created))
    }

    async fn handle_existing_on_request(
        &self,
        caller: &Caller,
        mut tx: sqlx::Transaction<'_, sqlx::Postgres>,
        existing: ExistingContactRow,
        locked_other_user_id: Option<Uuid>,
    ) -> Result<RequestOutcome, ContactsError> {
        match (existing.direction, existing.status) {
            (ContactDirection::Outgoing, ContactStatus::Pending) => {
                let contact =
                    fetch_contact_by_id(&mut tx, caller.org_id, caller.user_id, existing.id)
                        .await?;
                tx.commit().await?;
                Ok(RequestOutcome::Created(contact))
            }
            (ContactDirection::Incoming, ContactStatus::Pending) => {
                let (Some(other_user_id), Some(other_org_id)) =
                    (existing.contact_user_id, existing.contact_org_id)
                else {
                    return Err(ContactsError::Conflict(
                        "This contact request can no longer be accepted.",
                    ));
                };
                if locked_other_user_id != Some(other_user_id) {
                    acquire_pair_lock(&mut tx, caller.user_id, other_user_id).await?;
                }
                let accepted =
                    accept_pair_in_tx(caller, &mut tx, existing.id, other_user_id, other_org_id)
                        .await?;
                tx.commit().await?;
                Ok(RequestOutcome::Accepted(accepted))
            }
            (_, ContactStatus::Accepted | ContactStatus::Blocked) => Err(ContactsError::Conflict(
                "A contact connection already exists for this address.",
            )),
        }
    }

    /// Accepts an incoming pending request owned by the caller.
    pub async fn accept(
        &self,
        caller: &Caller,
        id: ContactId,
    ) -> Result<ExternalContact, ContactsError> {
        let id = id.as_uuid();
        caller.require_not_guest()?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        require_active_non_guest(&mut tx, caller).await?;

        let row = lock_row_with_pair_lock(&mut tx, caller, id).await?;
        if row.direction != ContactDirection::Incoming || row.status != ContactStatus::Pending {
            return Err(ContactsError::Conflict(
                "Only a pending incoming contact request can be accepted.",
            ));
        }

        let (Some(other_user_id), Some(other_org_id)) = (row.contact_user_id, row.contact_org_id)
        else {
            return Err(ContactsError::Conflict(
                "This contact request can no longer be accepted.",
            ));
        };

        let accepted = accept_pair_in_tx(caller, &mut tx, id, other_user_id, other_org_id).await?;
        tx.commit().await?;
        Ok(accepted)
    }

    /// Blocks an incoming pending request or an accepted connection owned by the caller.
    pub async fn block(
        &self,
        caller: &Caller,
        id: ContactId,
    ) -> Result<ExternalContact, ContactsError> {
        let id = id.as_uuid();
        caller.require_not_guest()?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        require_active_non_guest(&mut tx, caller).await?;

        let row = lock_row_with_pair_lock(&mut tx, caller, id).await?;
        let allowed = matches!(
            (row.direction, row.status),
            (ContactDirection::Incoming, ContactStatus::Pending) | (_, ContactStatus::Accepted)
        );
        if !allowed {
            return Err(ContactsError::Conflict(
                "This contact connection cannot be blocked.",
            ));
        }

        let (Some(other_user_id), Some(other_org_id)) = (row.contact_user_id, row.contact_org_id)
        else {
            return Err(ContactsError::Conflict(
                "This contact connection cannot be blocked.",
            ));
        };

        sqlx::query(
            "UPDATE contact_connections \
             SET status = 'blocked', updated_at = now() \
             WHERE id = $1 AND org_id = $2 AND user_id = $3",
        )
        .bind(id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;

        delete_counterpart_in_tx(&mut tx, caller, other_user_id, other_org_id).await?;

        self.pair_hook
            .pair_closed(
                &mut tx,
                (caller.org_id, caller.user_id),
                (other_org_id, other_user_id),
            )
            .await?;

        caller
            .audit(
                &mut tx,
                "contact.blocked",
                AUDIT_OBJECT_TYPE,
                id,
                serde_json::json!({
                    "contactUserId": other_user_id.to_string(),
                    "contactOrgId": other_org_id.to_string(),
                }),
            )
            .await?;

        let blocked = fetch_contact_by_id(&mut tx, caller.org_id, caller.user_id, id).await?;
        tx.commit().await?;
        self.pair_hook.committed();
        Ok(blocked)
    }

    /// Deletes the caller's external contact row in any state (cancel, decline, remove, unblock).
    pub async fn remove(&self, caller: &Caller, id: ContactId) -> Result<(), ContactsError> {
        let id = id.as_uuid();
        caller.require_not_guest()?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        require_active_non_guest(&mut tx, caller).await?;

        let row = lock_row_with_pair_lock(&mut tx, caller, id).await?;

        let deleted_rows = match (row.contact_user_id, row.contact_org_id, row.status) {
            (
                Some(other_user_id),
                Some(other_org_id),
                ContactStatus::Pending | ContactStatus::Accepted,
            ) => {
                let result = sqlx::query(
                    "DELETE FROM contact_connections \
                     WHERE id = $1 AND org_id = $2 AND user_id = $3",
                )
                .bind(id)
                .bind(caller.org_id)
                .bind(caller.user_id)
                .execute(&mut *tx)
                .await?;
                if result.rows_affected() > 0 {
                    delete_counterpart_in_tx(&mut tx, caller, other_user_id, other_org_id).await?;
                }
                result.rows_affected()
            }
            _ => {
                // Concurrency rule: shadow and blocked rows always carry this guard in DELETE.
                let result = sqlx::query(
                    "DELETE FROM contact_connections \
                     WHERE id = $1 AND org_id = $2 AND user_id = $3 \
                       AND (contact_user_id IS NULL OR status = 'blocked')",
                )
                .bind(id)
                .bind(caller.org_id)
                .bind(caller.user_id)
                .execute(&mut *tx)
                .await?;
                result.rows_affected()
            }
        };

        if deleted_rows == 0 {
            return Err(ContactsError::NotFound);
        }

        let removed_accepted = match (row.contact_user_id, row.contact_org_id, row.status) {
            (Some(other_user_id), Some(other_org_id), ContactStatus::Accepted) => {
                Some((other_org_id, other_user_id))
            }
            _ => None,
        };
        if let Some(other) = removed_accepted {
            self.pair_hook
                .pair_closed(&mut tx, (caller.org_id, caller.user_id), other)
                .await?;
        }

        caller
            .audit(
                &mut tx,
                "contact.removed",
                AUDIT_OBJECT_TYPE,
                id,
                serde_json::json!({}),
            )
            .await?;

        tx.commit().await?;
        if removed_accepted.is_some() {
            self.pair_hook.committed();
        }
        Ok(())
    }
}

fn invalid_field(field: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: "invalid".to_owned(),
        message: message.to_owned(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn email_validation_trims_normalizes_and_rejects_bad_shapes() {
        let (trimmed, normalized) = validate_request_email("  Ada@Example.COM ").unwrap();
        assert_eq!(trimmed, "Ada@Example.COM");
        assert_eq!(normalized, "ada@example.com");

        for bad in ["", "   ", "nope", "@example.com", "ada@", "a\0b@x.test"] {
            let err = validate_request_email(bad).unwrap_err();
            match err {
                ContactsError::Invalid(fields) => {
                    assert_eq!(fields.len(), 1);
                    assert_eq!(fields[0].field, "/email");
                }
                other => panic!("expected Invalid for {bad:?}, got {other:?}"),
            }
        }

        // Combining characters that shrink under NFKC must still respect contact_email's 254-char cap.
        let over_254_chars = format!("{}@b.cd", "A\u{030A}".repeat(130));
        assert!(over_254_chars.chars().count() > 254);
        assert!(matches!(
            validate_request_email(&over_254_chars),
            Err(ContactsError::Invalid(_))
        ));
    }

    #[test]
    fn list_query_parser_validates_all_parameters_together() {
        let ok = parse_list_query(Some("10"), None, Some("pending"), Some("outgoing")).unwrap();
        assert_eq!(ok.page.limit, 10);
        assert_eq!(ok.status, Some(ContactStatus::Pending));
        assert_eq!(ok.direction, Some(ContactDirection::Outgoing));

        let err = parse_list_query(Some("0"), Some("%%%"), Some("friends"), Some("sideways"))
            .unwrap_err();
        match err {
            ContactsError::Invalid(fields) => {
                let names: Vec<&str> = fields.iter().map(|f| f.field.as_str()).collect();
                assert_eq!(names, ["limit", "cursor", "status", "direction"]);
            }
            other => panic!("expected Invalid, got {other:?}"),
        }
    }
}
