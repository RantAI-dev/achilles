//! Docs comments, mentions, and mention-candidate HTTP routes.
//!
//! No Rust string literal under `crates/` may contain `/v1/docs/` because `rust_reads_test.sh`
//! treats `docs/` in a string literal as a read of the repository `docs/` directory.

pub(crate) mod handlers;
pub(crate) mod types;

use axum::Router;
use axum::routing::{get, post};

use crate::body_limit::DOCS_BODY_MAX_BYTES;
use crate::org::OrgState;

const DOCS_PREFIX: &str = "/v1/docs";

fn docs_route(suffix: &str) -> String {
    format!("{DOCS_PREFIX}{suffix}")
}

/// All Docs comments and mentions routes, mounted in `module_routes`.
pub(crate) fn router() -> Router<OrgState> {
    Router::new()
        .route(
            &docs_route("/{assetId}/comment-threads"),
            get(handlers::list_threads).post(handlers::create_thread),
        )
        .route(
            &docs_route("/{assetId}/comment-threads/{threadId}"),
            get(handlers::get_thread).patch(handlers::resolve_thread),
        )
        .route(
            &docs_route("/{assetId}/comment-threads/{threadId}/comments"),
            get(handlers::list_comments).post(handlers::create_comment),
        )
        .route(
            &docs_route("/{assetId}/comments/{commentId}"),
            get(handlers::get_comment)
                .patch(handlers::edit_comment)
                .delete(handlers::delete_comment),
        )
        .route(
            &docs_route("/{assetId}/mention-candidates"),
            get(handlers::mention_candidates),
        )
        .route(
            &docs_route("/{assetId}/mentions"),
            post(handlers::notify_mentions),
        )
        .layer(axum::extract::DefaultBodyLimit::max(DOCS_BODY_MAX_BYTES))
}

/// OpenAPI paths and schemas for Docs comments and mentions.
pub(crate) fn openapi() -> utoipa::openapi::OpenApi {
    use utoipa::OpenApi as _;
    handlers::DocsDoc::openapi()
}
