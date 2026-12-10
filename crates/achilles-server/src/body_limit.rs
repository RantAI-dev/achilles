//! The one default request-body size limit for the server.
//!
//! The demo door keeps its own copy of this value in `apps/web/src/demo/http.ts`; a test compares
//! the two so they cannot drift apart.

/// The largest request body accepted by the server's default routes.
pub(crate) const MAX_BODY_BYTES: usize = 16 * 1024;
