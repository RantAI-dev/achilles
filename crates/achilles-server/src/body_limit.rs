//! The one default request-body size limit for the server.
//!
//! The demo door keeps its own copy of this value in `apps/web/src/demo/http.ts`; a test compares
//! the two so they cannot drift apart.

/// The largest request body accepted by the server's default routes.
pub(crate) const MAX_BODY_BYTES: usize = 16 * 1024;

/// The largest body of `POST /v1/blobs/multipart/{id}/complete`: 512 numbered ETags do not fit
/// the default. The demo's copy is in `apps/web/src/demo/handlers/multipart.ts`.
pub(crate) const MULTIPART_COMPLETE_MAX_BYTES: usize = 128 * 1024;

/// The largest thumbnail body accepted by `PUT /v1/workspace/assets/{assetId}/thumbnail`
/// (256 KiB). The route enforces it while the body is read.
pub(crate) const THUMBNAIL_MAX_BYTES: usize = 262_144;
