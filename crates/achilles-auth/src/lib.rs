//! Invite-only email and password auth for Achilles (docs/ARCHITECTURE.md §4.1). No HTTP here: the
//! server maps `AuthError` to the standard error envelope.
