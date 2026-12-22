//! Service orchestration for Docs comment threads, replies, edits, deletes, and mentions.

use std::sync::Arc;

use achilles_core::asset_kind::AssetKind;
use achilles_core::idempotency::{IdempotencyHeader, validate_optional_idempotency_header};
use achilles_db::idempotency::{
    DEFAULT_IDEMPOTENCY_TTL_SECS, IdempotencyClaim, SCOPE_DOC_COMMENT_CREATE,
    SCOPE_DOC_COMMENT_THREAD_CREATE, claim_idempotency_key,
};
use achilles_perm::PermissionService;
use achilles_workspace::assets::AssetRole;
use achilles_workspace::{WorkspaceCaller, WorkspaceService};
use sqlx::PgPool;
use tokio::sync::Notify;
use uuid::Uuid;

use super::anchor::decode_anchor_end;
use super::events;
use super::rules::{
    can_delete_comment, can_resolve_thread, comment_create_request_hash, decode_comment_cursor,
    decode_thread_cursor, newly_mentioned_recipients, reply_notification_recipients, sorted_unique,
    thread_create_request_hash, validate_body, validate_generation, validate_mention_list,
    validate_quoted_text,
};
use super::store;
use super::{
    Comment, CommentPage, CommentsError, CreateCommentInput, CreateThreadInput, EditCommentInput,
    MentionScope, NoopThreadChangeNotifier, Thread, ThreadChange, ThreadChangeNotifier,
    ThreadFilter, ThreadPage,
};

/// Service managing Docs comments, mentions, and candidate queries.
#[derive(Clone)]
pub struct DocsCommentsService {
    pub(super) pool: PgPool,
    pub(super) perm: Arc<dyn PermissionService>,
    pub(super) workspace: WorkspaceService,
    outbox_wake: Option<Arc<Notify>>,
    thread_notifier: Arc<dyn ThreadChangeNotifier>,
}

impl DocsCommentsService {
    #[must_use]
    pub fn new(
        pool: PgPool,
        perm: Arc<dyn PermissionService>,
        workspace: WorkspaceService,
    ) -> Self {
        Self {
            pool,
            perm,
            workspace,
            outbox_wake: None,
            thread_notifier: Arc::new(NoopThreadChangeNotifier),
        }
    }

    #[must_use]
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    #[must_use]
    pub fn with_thread_notifier(mut self, notifier: Arc<dyn ThreadChangeNotifier>) -> Self {
        self.thread_notifier = notifier;
        self
    }

    pub(super) fn wake_outbox(&self) {
        if let Some(wake) = &self.outbox_wake {
            wake.notify_one();
        }
    }

    fn notify_thread_change(
        &self,
        org_id: Uuid,
        asset_id: Uuid,
        thread_id: Uuid,
        change: ThreadChange,
    ) {
        self.thread_notifier
            .notify(org_id, asset_id, thread_id, change);
    }

    /// Checks read access (`document_access`) for a Docs asset and minimum role.
    pub(super) async fn require_read_access(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        required_role: AssetRole,
    ) -> Result<AssetRole, CommentsError> {
        let info = self.workspace.document_access(caller, asset_id).await?;
        let Some(info) = info else {
            return Err(CommentsError::NotFound);
        };
        if info.kind != AssetKind::Doc {
            return Err(CommentsError::NotFound);
        }
        if info.role < required_role {
            return Err(CommentsError::PermissionDenied);
        }
        Ok(info.role)
    }

    /// Lists anchored comment threads on `asset_id` (newest first).
    pub async fn list_threads(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        filter: ThreadFilter,
        limit: i64,
        cursor: Option<&str>,
    ) -> Result<ThreadPage, CommentsError> {
        let role = self
            .require_read_access(caller, asset_id, AssetRole::Commenter)
            .await?;
        let parsed_cursor = cursor
            .map(|raw| decode_thread_cursor(raw, filter.as_str()))
            .transpose()?;
        let mut tx = achilles_db::begin_request(&self.pool)
            .await
            .map_err(CommentsError::Database)?;
        let page = store::list_threads(
            &mut tx,
            caller.org_id,
            asset_id,
            filter,
            limit,
            parsed_cursor.as_ref(),
            caller.user_id,
            role,
        )
        .await?;
        tx.commit().await.map_err(CommentsError::Database)?;
        Ok(page)
    }

    /// Creates an anchored comment thread with its root comment.
    pub async fn create_thread(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        input: CreateThreadInput,
        idempotency_header: IdempotencyHeader<'_>,
    ) -> Result<Thread, CommentsError> {
        let mut tx = achilles_db::begin_request(&self.pool)
            .await
            .map_err(CommentsError::Database)?;
        let access = self
            .workspace
            .lock_document_write(&mut tx, caller, asset_id, AssetRole::Commenter)
            .await?;

        let mut errors = Vec::new();
        let key = validate_optional_idempotency_header(idempotency_header, &mut errors);
        let anchor_start = match decode_anchor_end(&input.anchor.start, "/anchor/start") {
            Ok(bytes) => bytes,
            Err(err) => {
                errors.push(err);
                Vec::new()
            }
        };
        let anchor_end = match decode_anchor_end(&input.anchor.end, "/anchor/end") {
            Ok(bytes) => bytes,
            Err(err) => {
                errors.push(err);
                Vec::new()
            }
        };
        let generation = validate_generation(input.generation, &mut errors);
        let quoted_text = validate_quoted_text(&input.quoted_text, &mut errors);
        let body = validate_body(&input.body, &mut errors);
        let mentions = validate_mention_list(
            input.mention_user_ids.as_deref(),
            "/mentionUserIds",
            false,
            &mut errors,
        );
        if !errors.is_empty() {
            return Err(CommentsError::Invalid(errors));
        }

        let thread_id = Uuid::now_v7();
        if let Some(request_key) = key.as_deref() {
            let hash = thread_create_request_hash(
                asset_id,
                &anchor_start,
                &anchor_end,
                generation,
                &quoted_text,
                &body,
                &mentions,
            );
            match claim_idempotency_key(
                &mut tx,
                access.caller.org_id,
                access.caller.user_id,
                SCOPE_DOC_COMMENT_THREAD_CREATE,
                request_key,
                &hash,
                thread_id,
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
                IdempotencyClaim::Replay(existing_id) => {
                    let existing = store::fetch_thread(
                        &mut tx,
                        access.caller.org_id,
                        asset_id,
                        existing_id,
                        access.caller.user_id,
                        access.role,
                    )
                    .await
                    .map_err(CommentsError::Database)?
                    .ok_or(CommentsError::NotFound)?;
                    tx.commit().await.map_err(CommentsError::Database)?;
                    return Ok(existing);
                }
            }
        }

        self.validate_mention_recipients(
            &mut tx,
            &access.caller,
            asset_id,
            MentionScope::Comments,
            &mentions,
            "/mentionUserIds",
        )
        .await?;

        let root_comment_id = Uuid::now_v7();
        store::insert_thread(
            &mut tx,
            access.caller.org_id,
            asset_id,
            thread_id,
            root_comment_id,
            &anchor_start,
            &anchor_end,
            generation,
            &quoted_text,
            access.caller.user_id,
            &body,
            &mentions,
        )
        .await
        .map_err(CommentsError::Database)?;

        let mention_recipients: Vec<Uuid> = sorted_unique(&mentions)
            .into_iter()
            .filter(|id| *id != access.caller.user_id)
            .collect();
        events::emit_comment_created(
            &mut tx,
            access.caller.org_id,
            asset_id,
            thread_id,
            root_comment_id,
            access.caller.user_id,
            true,
            &mention_recipients,
            &[],
        )
        .await?;

        let created = store::fetch_thread(
            &mut tx,
            access.caller.org_id,
            asset_id,
            thread_id,
            access.caller.user_id,
            access.role,
        )
        .await
        .map_err(CommentsError::Database)?
        .ok_or(CommentsError::NotFound)?;

        tx.commit().await.map_err(CommentsError::Database)?;
        self.wake_outbox();
        self.notify_thread_change(
            access.caller.org_id,
            asset_id,
            thread_id,
            ThreadChange::Created,
        );
        Ok(created)
    }

    /// Reads one thread on `asset_id`.
    pub async fn get_thread(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        thread_id: Uuid,
    ) -> Result<Thread, CommentsError> {
        let role = self
            .require_read_access(caller, asset_id, AssetRole::Commenter)
            .await?;
        let mut tx = achilles_db::begin_request(&self.pool)
            .await
            .map_err(CommentsError::Database)?;
        let thread = store::fetch_thread(
            &mut tx,
            caller.org_id,
            asset_id,
            thread_id,
            caller.user_id,
            role,
        )
        .await
        .map_err(CommentsError::Database)?
        .ok_or(CommentsError::NotFound)?;
        tx.commit().await.map_err(CommentsError::Database)?;
        Ok(thread)
    }

    /// Idempotently resolves or reopens a thread on `asset_id`.
    pub async fn set_thread_resolved(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        thread_id: Uuid,
        is_resolved: bool,
    ) -> Result<Thread, CommentsError> {
        let mut tx = achilles_db::begin_request(&self.pool)
            .await
            .map_err(CommentsError::Database)?;
        let access = self
            .workspace
            .lock_document_write(&mut tx, caller, asset_id, AssetRole::Commenter)
            .await?;
        let thread = store::lock_thread(&mut tx, access.caller.org_id, asset_id, thread_id)
            .await
            .map_err(CommentsError::Database)?
            .ok_or(CommentsError::NotFound)?;
        if !can_resolve_thread(access.role, thread.created_by, access.caller.user_id) {
            return Err(CommentsError::PermissionDenied);
        }
        let changed = thread.resolved_at_present != is_resolved;
        if changed {
            store::set_thread_resolved(
                &mut tx,
                access.caller.org_id,
                asset_id,
                thread_id,
                is_resolved,
                access.caller.user_id,
            )
            .await
            .map_err(CommentsError::Database)?;
        }
        let updated = store::fetch_thread(
            &mut tx,
            access.caller.org_id,
            asset_id,
            thread_id,
            access.caller.user_id,
            access.role,
        )
        .await
        .map_err(CommentsError::Database)?
        .ok_or(CommentsError::NotFound)?;
        tx.commit().await.map_err(CommentsError::Database)?;
        if changed {
            self.notify_thread_change(
                access.caller.org_id,
                asset_id,
                thread_id,
                ThreadChange::Updated,
            );
        }
        Ok(updated)
    }

    /// Lists comments in a thread oldest first (root included).
    pub async fn list_comments(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        thread_id: Uuid,
        limit: i64,
        cursor: Option<&str>,
    ) -> Result<CommentPage, CommentsError> {
        let role = self
            .require_read_access(caller, asset_id, AssetRole::Commenter)
            .await?;
        let mut tx = achilles_db::begin_request(&self.pool)
            .await
            .map_err(CommentsError::Database)?;
        if !store::thread_exists(&mut tx, caller.org_id, asset_id, thread_id)
            .await
            .map_err(CommentsError::Database)?
        {
            return Err(CommentsError::NotFound);
        }
        let parsed_cursor = cursor
            .map(|raw| decode_comment_cursor(raw, thread_id))
            .transpose()?;
        let page = store::list_comments(
            &mut tx,
            caller.org_id,
            asset_id,
            thread_id,
            limit,
            parsed_cursor.as_ref(),
            caller.user_id,
            role,
        )
        .await?;
        tx.commit().await.map_err(CommentsError::Database)?;
        Ok(page)
    }

    /// Posts a reply comment in `thread_id`, reopening it if resolved.
    pub async fn create_comment(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        thread_id: Uuid,
        input: CreateCommentInput,
        idempotency_header: IdempotencyHeader<'_>,
    ) -> Result<Comment, CommentsError> {
        let mut tx = achilles_db::begin_request(&self.pool)
            .await
            .map_err(CommentsError::Database)?;
        let access = self
            .workspace
            .lock_document_write(&mut tx, caller, asset_id, AssetRole::Commenter)
            .await?;
        store::lock_thread(&mut tx, access.caller.org_id, asset_id, thread_id)
            .await
            .map_err(CommentsError::Database)?
            .ok_or(CommentsError::NotFound)?;

        let mut errors = Vec::new();
        let key = validate_optional_idempotency_header(idempotency_header, &mut errors);
        let body = validate_body(&input.body, &mut errors);
        let mentions = validate_mention_list(
            input.mention_user_ids.as_deref(),
            "/mentionUserIds",
            false,
            &mut errors,
        );
        if !errors.is_empty() {
            return Err(CommentsError::Invalid(errors));
        }

        let comment_id = Uuid::now_v7();
        if let Some(request_key) = key.as_deref() {
            let hash = comment_create_request_hash(asset_id, thread_id, &body, &mentions);
            match claim_idempotency_key(
                &mut tx,
                access.caller.org_id,
                access.caller.user_id,
                SCOPE_DOC_COMMENT_CREATE,
                request_key,
                &hash,
                comment_id,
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
                IdempotencyClaim::Replay(existing_id) => {
                    let existing = store::fetch_comment(
                        &mut tx,
                        access.caller.org_id,
                        asset_id,
                        existing_id,
                        access.caller.user_id,
                        access.role,
                    )
                    .await
                    .map_err(CommentsError::Database)?
                    .ok_or(CommentsError::NotFound)?;
                    tx.commit().await.map_err(CommentsError::Database)?;
                    return Ok(existing);
                }
            }
        }

        self.validate_mention_recipients(
            &mut tx,
            &access.caller,
            asset_id,
            MentionScope::Comments,
            &mentions,
            "/mentionUserIds",
        )
        .await?;

        // Snapshot prior participants under the thread lock before inserting the reply.
        let prior_participants =
            store::list_thread_participants(&mut tx, access.caller.org_id, asset_id, thread_id)
                .await
                .map_err(CommentsError::Database)?;
        let raw_reply_recipients =
            reply_notification_recipients(prior_participants, access.caller.user_id, &mentions);
        let reply_holders = self
            .workspace
            .document_role_holders(
                &mut tx,
                access.caller.org_id,
                asset_id,
                AssetRole::Commenter,
                &raw_reply_recipients,
            )
            .await?;
        let reply_recipients: Vec<Uuid> = raw_reply_recipients
            .into_iter()
            .filter(|id| reply_holders.contains(id))
            .collect();

        store::insert_reply_and_reopen(
            &mut tx,
            access.caller.org_id,
            asset_id,
            thread_id,
            comment_id,
            access.caller.user_id,
            &body,
            &mentions,
        )
        .await
        .map_err(CommentsError::Database)?;

        let mention_recipients: Vec<Uuid> = sorted_unique(&mentions)
            .into_iter()
            .filter(|id| *id != access.caller.user_id)
            .collect();
        events::emit_comment_created(
            &mut tx,
            access.caller.org_id,
            asset_id,
            thread_id,
            comment_id,
            access.caller.user_id,
            false,
            &mention_recipients,
            &reply_recipients,
        )
        .await?;

        let created = store::fetch_comment(
            &mut tx,
            access.caller.org_id,
            asset_id,
            comment_id,
            access.caller.user_id,
            access.role,
        )
        .await
        .map_err(CommentsError::Database)?
        .ok_or(CommentsError::NotFound)?;

        tx.commit().await.map_err(CommentsError::Database)?;
        self.wake_outbox();
        self.notify_thread_change(
            access.caller.org_id,
            asset_id,
            thread_id,
            ThreadChange::Updated,
        );
        Ok(created)
    }

    /// Reads one comment on `asset_id`.
    pub async fn get_comment(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        comment_id: Uuid,
    ) -> Result<Comment, CommentsError> {
        let role = self
            .require_read_access(caller, asset_id, AssetRole::Commenter)
            .await?;
        let mut tx = achilles_db::begin_request(&self.pool)
            .await
            .map_err(CommentsError::Database)?;
        let comment = store::fetch_comment(
            &mut tx,
            caller.org_id,
            asset_id,
            comment_id,
            caller.user_id,
            role,
        )
        .await
        .map_err(CommentsError::Database)?
        .ok_or(CommentsError::NotFound)?;
        tx.commit().await.map_err(CommentsError::Database)?;
        Ok(comment)
    }

    /// Edits a comment's body (own comments only) and optionally replaces its mentions.
    pub async fn edit_comment(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        comment_id: Uuid,
        input: EditCommentInput,
    ) -> Result<Comment, CommentsError> {
        let mut tx = achilles_db::begin_request(&self.pool)
            .await
            .map_err(CommentsError::Database)?;
        let access = self
            .workspace
            .lock_document_write(&mut tx, caller, asset_id, AssetRole::Commenter)
            .await?;
        let thread_id =
            store::find_comment_thread_id(&mut tx, access.caller.org_id, asset_id, comment_id)
                .await
                .map_err(CommentsError::Database)?
                .ok_or(CommentsError::NotFound)?;
        store::lock_thread(&mut tx, access.caller.org_id, asset_id, thread_id)
            .await
            .map_err(CommentsError::Database)?
            .ok_or(CommentsError::NotFound)?;
        let existing = store::lock_comment(
            &mut tx,
            access.caller.org_id,
            asset_id,
            thread_id,
            comment_id,
        )
        .await
        .map_err(CommentsError::Database)?
        .ok_or(CommentsError::NotFound)?;

        if existing.author_id != Some(access.caller.user_id) {
            return Err(CommentsError::PermissionDenied);
        }

        let mut errors = Vec::new();
        let body = validate_body(&input.body, &mut errors);
        let new_mentions = match input.mention_user_ids.as_deref() {
            Some(ids) => validate_mention_list(Some(ids), "/mentionUserIds", false, &mut errors),
            None => existing.mention_user_ids.clone(),
        };
        if !errors.is_empty() {
            return Err(CommentsError::Invalid(errors));
        }

        // Only newly added mentions are validated: stored mentions of users who lost access remain valid.
        if input.mention_user_ids.is_some() {
            let added: Vec<Uuid> = new_mentions
                .iter()
                .copied()
                .filter(|id| !existing.mention_user_ids.contains(id))
                .collect();
            self.validate_mention_recipients(
                &mut tx,
                &access.caller,
                asset_id,
                MentionScope::Comments,
                &added,
                "/mentionUserIds",
            )
            .await?;
        }

        store::update_comment(
            &mut tx,
            access.caller.org_id,
            asset_id,
            comment_id,
            &body,
            &new_mentions,
        )
        .await
        .map_err(CommentsError::Database)?;

        let newly_mentioned = if input.mention_user_ids.is_some() {
            newly_mentioned_recipients(
                &existing.mention_user_ids,
                &new_mentions,
                access.caller.user_id,
            )
        } else {
            Vec::new()
        };
        if !newly_mentioned.is_empty() {
            events::emit_comment_mentioned(
                &mut tx,
                access.caller.org_id,
                asset_id,
                thread_id,
                comment_id,
                access.caller.user_id,
                &newly_mentioned,
            )
            .await?;
        }

        let updated = store::fetch_comment(
            &mut tx,
            access.caller.org_id,
            asset_id,
            comment_id,
            access.caller.user_id,
            access.role,
        )
        .await
        .map_err(CommentsError::Database)?
        .ok_or(CommentsError::NotFound)?;

        tx.commit().await.map_err(CommentsError::Database)?;
        if !newly_mentioned.is_empty() {
            self.wake_outbox();
        }
        self.notify_thread_change(
            access.caller.org_id,
            asset_id,
            thread_id,
            ThreadChange::Updated,
        );
        Ok(updated)
    }

    /// Hard-deletes a reply comment or (if root) the whole thread with its replies.
    pub async fn delete_comment(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        comment_id: Uuid,
    ) -> Result<(), CommentsError> {
        let mut tx = achilles_db::begin_request(&self.pool)
            .await
            .map_err(CommentsError::Database)?;
        let access = self
            .workspace
            .lock_document_write(&mut tx, caller, asset_id, AssetRole::Commenter)
            .await?;
        let thread_id =
            store::find_comment_thread_id(&mut tx, access.caller.org_id, asset_id, comment_id)
                .await
                .map_err(CommentsError::Database)?
                .ok_or(CommentsError::NotFound)?;
        store::lock_thread(&mut tx, access.caller.org_id, asset_id, thread_id)
            .await
            .map_err(CommentsError::Database)?
            .ok_or(CommentsError::NotFound)?;
        let existing = store::lock_comment(
            &mut tx,
            access.caller.org_id,
            asset_id,
            thread_id,
            comment_id,
        )
        .await
        .map_err(CommentsError::Database)?
        .ok_or(CommentsError::NotFound)?;

        if !can_delete_comment(access.role, existing.author_id, access.caller.user_id) {
            return Err(CommentsError::PermissionDenied);
        }

        let deleted_ids = if existing.is_root {
            let all_ids =
                store::list_thread_comment_ids(&mut tx, access.caller.org_id, asset_id, thread_id)
                    .await
                    .map_err(CommentsError::Database)?;
            store::delete_thread_row(&mut tx, access.caller.org_id, asset_id, thread_id)
                .await
                .map_err(CommentsError::Database)?;
            events::audit_thread_deleted(
                &mut tx,
                &access.caller,
                asset_id,
                thread_id,
                existing.id,
                existing.author_id,
            )
            .await?;
            all_ids
        } else {
            store::delete_comment_row(&mut tx, access.caller.org_id, asset_id, existing.id)
                .await
                .map_err(CommentsError::Database)?;
            events::audit_comment_deleted(
                &mut tx,
                &access.caller,
                asset_id,
                thread_id,
                existing.id,
                existing.author_id,
            )
            .await?;
            vec![existing.id]
        };

        events::emit_comment_deleted(
            &mut tx,
            access.caller.org_id,
            asset_id,
            thread_id,
            existing.id,
            &deleted_ids,
            existing.is_root,
            access.caller.user_id,
        )
        .await?;

        tx.commit().await.map_err(CommentsError::Database)?;
        self.wake_outbox();
        let change = if existing.is_root {
            ThreadChange::Deleted
        } else {
            ThreadChange::Updated
        };
        self.notify_thread_change(access.caller.org_id, asset_id, thread_id, change);
        Ok(())
    }
}
