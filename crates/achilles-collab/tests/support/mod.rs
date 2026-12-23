#![allow(
    dead_code,
    unused_imports,
    reason = "each test file uses a different part of the harness"
)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The shared harness of the document socket acceptance tests (W4-3 PR B): an in-memory transport,
//! a fake store, a fake access check, a test handler, a Yjs peer built with yrs, and a client that
//! drives one socket. Written before the build; do not edit to make a test pass.

pub mod access;
pub mod client;
pub mod handler;
pub mod harness;
pub mod peer;
pub mod store;
pub mod transport;
pub mod wait;

pub use access::FakeAccess;
pub use client::{Client, Next, Synced, WAIT};
pub use handler::{ROOT, TestHandler};
pub use harness::{
    EMPTY_STATE_VECTOR, FakeSessions, GENERATION, Harness, IP, ORIGIN, connect_socket,
    issue_ticket, new_session, open_socket,
};
pub use peer::Peer;
pub use store::{AppendFault, Call, FakeStore};
pub use wait::wait_until;
