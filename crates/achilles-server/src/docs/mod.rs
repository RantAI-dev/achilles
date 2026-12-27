//! Comments, mentions and mention candidates of a Doc or a deck, a Doc created from a chat, and
//! the Markdown and Word exports.
//!
//! No Rust string literal under `crates/` may contain `/v1/docs/` because `rust_reads_test.sh`
//! treats `docs/` in a string literal as a read of the repository `docs/` directory.

pub(crate) mod card;
mod export;
mod export_docx;
mod from_chat;
pub(crate) mod handlers;
mod slide_threads;
pub(crate) mod types;

use axum::Router;
use axum::routing::{get, post};

use crate::body_limit::DOCS_BODY_MAX_BYTES;
use crate::crdt::CrdtState;
use crate::org::OrgState;

const DOCS_PREFIX: &str = "/v1/docs";

fn docs_route(suffix: &str) -> String {
    format!("{DOCS_PREFIX}{suffix}")
}

/// All Docs routes, mounted in `module_routes`.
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
        // `{id}`, as the chat routes under this prefix name it: the router refuses two names.
        .route(
            "/v1/conversations/{id}/docs",
            post(from_chat::create_doc_from_chat),
        )
        .merge(slide_threads::router())
        .layer(axum::extract::DefaultBodyLimit::max(DOCS_BODY_MAX_BYTES))
}

/// The Docs routes on the document state: an export takes one of the merge slots of the state
/// route.
pub(crate) fn export_router() -> Router<CrdtState> {
    Router::new()
        .route(
            &docs_route("/{assetId}/markdown"),
            get(export::export_markdown),
        )
        .route(
            &docs_route("/{assetId}/exports"),
            post(export_docx::export_docx),
        )
}

/// OpenAPI paths and schemas of the Docs routes and of the comment routes of a deck.
pub(crate) fn openapi() -> utoipa::openapi::OpenApi {
    use utoipa::OpenApi as _;
    let mut doc = handlers::DocsDoc::openapi();
    doc.merge(slide_threads::SlideThreadsDoc::openapi());
    doc.merge(from_chat::FromChatDoc::openapi());
    doc.merge(export::ExportDoc::openapi());
    doc.merge(export_docx::ExportDocx::openapi());
    doc
}
