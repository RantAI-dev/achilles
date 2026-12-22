//! Mention recipient validation, mention candidates paging, and body mention notifications.

use achilles_core::error::FieldError;
use achilles_core::idempotency::{IdempotencyHeader, validate_optional_idempotency_header};
use achilles_db::idempotency::{
    DEFAULT_IDEMPOTENCY_TTL_SECS, IdempotencyClaim, SCOPE_DOC_MENTION_NOTIFY, claim_idempotency_key,
};
use achilles_perm::{ObjectRef, ObjectType, OrgId, Relation, Subject, SubjectType};
use achilles_workspace::WorkspaceCaller;
use achilles_workspace::assets::AssetRole;
use sqlx::PgConnection;
use uuid::Uuid;

use super::events;
use super::rules::{
    decode_candidate_cursor, encode_candidate_cursor, mention_notify_request_hash, sorted_unique,
    validate_mention_list,
};
use super::service::DocsCommentsService;
use super::store;
use super::{Candidate, CandidatePage, CommentsError, MentionScope, Page};

const CANDIDATE_PAGE_SIZE: usize = 10;
const CANDIDATE_ASK_LIMIT: usize = 200;
const MAX_CANDIDATE_QUERY_CHARS: usize = 200;

impl DocsCommentsService {
    /// Validates that every id in `ids` (other than the caller) is in the caller's mention set
    /// for `scope` on `asset_id`. Returns one uniform 400 error on `field` if any id fails.
    pub(super) async fn validate_mention_recipients(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        scope: MentionScope,
        ids: &[Uuid],
        field: &str,
    ) -> Result<(), CommentsError> {
        let other_ids: Vec<Uuid> = ids
            .iter()
            .copied()
            .filter(|id| *id != caller.user_id)
            .collect();
        if other_ids.is_empty() {
            return Ok(());
        }
        let holders = self
            .workspace
            .document_role_holders(
                conn,
                caller.org_id,
                asset_id,
                scope.candidate_role(),
                &other_ids,
            )
            .await?;
        let mut all_valid = other_ids.iter().all(|id| holders.contains(id));
        if all_valid && caller.is_guest() {
            let visible =
                store::guest_visible_authors(conn, caller.org_id, asset_id, &other_ids).await?;
            all_valid = other_ids.iter().all(|id| visible.contains(id));
        }
        if !all_valid {
            return Err(CommentsError::field(
                field,
                "invalid",
                "One or more users cannot be mentioned on this document.",
            ));
        }
        Ok(())
    }

    /// Lists up to 10 mention candidates for `scope`, walking at most 200 matches in name order.
    pub async fn mention_candidates(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        scope: MentionScope,
        q: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<CandidatePage, CommentsError> {
        self.require_read_access(caller, asset_id, scope.caller_role())
            .await?;

        let mut errors = Vec::new();
        if let Some(text) = q
            && (text.chars().count() > MAX_CANDIDATE_QUERY_CHARS
                || text.chars().any(char::is_control))
        {
            errors.push(FieldError {
                field: "q".to_owned(),
                code: "invalid".to_owned(),
                message: "Search query must be at most 200 non-control characters.".to_owned(),
            });
        }
        let parsed_cursor = match cursor {
            Some(raw) => match decode_candidate_cursor(raw) {
                Ok(c) => Some(c),
                Err(CommentsError::Invalid(mut errs)) => {
                    errors.append(&mut errs);
                    None
                }
                Err(err) => return Err(err),
            },
            None => None,
        };
        if !errors.is_empty() {
            return Err(CommentsError::Invalid(errors));
        }

        let mut tx = achilles_db::begin_request(&self.pool)
            .await
            .map_err(CommentsError::Database)?;
        let fetch_limit = i64::try_from(CANDIDATE_ASK_LIMIT + 1).unwrap_or(201);
        let rows = store::fetch_mention_candidate_batch(
            &mut tx,
            caller.org_id,
            asset_id,
            caller.user_id,
            caller.is_guest(),
            q,
            parsed_cursor.as_ref().map(|c| c.name.as_str()),
            parsed_cursor.as_ref().map(|c| c.id),
            fetch_limit,
        )
        .await
        .map_err(CommentsError::Database)?;

        let has_more_in_db = rows.len() > CANDIDATE_ASK_LIMIT;
        let org = OrgId::new(caller.org_id)?;
        let object = ObjectRef::new(ObjectType::new("asset")?, asset_id)?;
        let relation = Relation::new(scope.candidate_role().as_str())?;

        let mut found = Vec::with_capacity(CANDIDATE_PAGE_SIZE);
        let mut last_asked: Option<(&str, Uuid)> = None;
        let mut stopped_early_with_more = false;

        for (idx, row) in rows.iter().take(CANDIDATE_ASK_LIMIT).enumerate() {
            let kind = if row.is_guest {
                SubjectType::Guest
            } else {
                SubjectType::User
            };
            let subject = Subject::new(kind, row.user_id)?;
            last_asked = Some((row.display_name.as_str(), row.user_id));
            if self
                .perm
                .check_on(&mut tx, org, &subject, &relation, &object)
                .await?
            {
                found.push(Candidate {
                    id: row.user_id,
                    display_name: row.display_name.clone(),
                    is_guest: row.is_guest,
                });
                if found.len() == CANDIDATE_PAGE_SIZE {
                    stopped_early_with_more = idx + 1 < rows.len();
                    break;
                }
            }
        }

        let next_cursor =
            if stopped_early_with_more || (found.len() < CANDIDATE_PAGE_SIZE && has_more_in_db) {
                last_asked
                    .map(|(name, id)| encode_candidate_cursor(name, id))
                    .transpose()?
            } else {
                None
            };

        tx.commit().await.map_err(CommentsError::Database)?;
        Ok(Page {
            data: found,
            next_cursor,
        })
    }

    /// Records body-mention notifications (`doc.mentioned`) for `user_ids` on `asset_id`.
    pub async fn notify_mentions(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        user_ids: Vec<Uuid>,
        idempotency_header: IdempotencyHeader<'_>,
    ) -> Result<(), CommentsError> {
        let mut tx = achilles_db::begin_request(&self.pool)
            .await
            .map_err(CommentsError::Database)?;
        let access = self
            .workspace
            .lock_document_write(&mut tx, caller, asset_id, AssetRole::Editor)
            .await?;

        let mut errors = Vec::new();
        let key = validate_optional_idempotency_header(idempotency_header, &mut errors);
        let deduped = validate_mention_list(Some(&user_ids), "/userIds", true, &mut errors);
        if !errors.is_empty() {
            return Err(CommentsError::Invalid(errors));
        }

        if let Some(request_key) = key.as_deref() {
            let hash = mention_notify_request_hash(asset_id, &deduped);
            match claim_idempotency_key(
                &mut tx,
                access.caller.org_id,
                access.caller.user_id,
                SCOPE_DOC_MENTION_NOTIFY,
                request_key,
                &hash,
                asset_id,
                DEFAULT_IDEMPOTENCY_TTL_SECS,
            )
            .await
            .map_err(CommentsError::Database)?
            {
                IdempotencyClaim::Claimed => {}
                IdempotencyClaim::HashMismatch => {
                    return Err(CommentsError::Conflict(
                        "Idempotency-Key was already used for a different request.",
                    ));
                }
                IdempotencyClaim::Replay(_) => {
                    tx.commit().await.map_err(CommentsError::Database)?;
                    return Ok(());
                }
            }
        }

        self.validate_mention_recipients(
            &mut tx,
            &access.caller,
            asset_id,
            MentionScope::Document,
            &deduped,
            "/userIds",
        )
        .await?;

        let recipients: Vec<Uuid> = sorted_unique(&deduped)
            .into_iter()
            .filter(|id| *id != access.caller.user_id)
            .collect();
        if !recipients.is_empty() {
            let seq_micros = events::db_clock_micros(&mut tx)
                .await
                .map_err(CommentsError::Database)?;
            events::emit_doc_mentioned(
                &mut tx,
                access.caller.org_id,
                asset_id,
                access.caller.user_id,
                &recipients,
                seq_micros,
            )
            .await?;
        }

        tx.commit().await.map_err(CommentsError::Database)?;
        if !recipients.is_empty() {
            self.wake_outbox();
        }
        Ok(())
    }
}
