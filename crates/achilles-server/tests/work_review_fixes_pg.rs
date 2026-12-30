#![cfg(feature = "pg-tests")]
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL integration tests for PR 507 Work code-review fixes.
mod work_review_fixes_pg {
    mod assets_and_docs;
    mod captures;
    mod chat_and_approvals;
    mod comment_attachments;
    pub(crate) mod common;
    mod feature_docs;
    mod meeting_source;
    mod org_cascade;
    mod outcomes_and_delivery;
    mod team_delete;
}
