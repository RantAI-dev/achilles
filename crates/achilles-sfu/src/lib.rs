//! Decisions a media server makes above the transport, for the paths Achilles uses: which layer a
//! subscriber gets, and how VP8 and RTP numbers are rewritten so a switch or a drop leaves no gap.
//!
//! Most of this crate is a Rust port of LiveKit server v1.14.1 (commit `8a74bad9`, Apache-2.0), see
//! `NOTICE`. Each ported file names its Go source. Code that is ours and not a port is in [`ours`].
//! Nothing here reads a clock or a random source, starts a thread or takes a lock: the caller
//! passes the time and the random start values.
#![deny(
    clippy::arithmetic_side_effects,
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss,
    reason = "Go wraps fixed-width integers silently, so every operator and cast says what it does at the limit"
)]

pub mod bitrates;
pub mod buffer;
pub mod bwe;
pub mod ccutils;
pub mod codec;
pub mod codecmunger;
pub mod forwarder;
pub mod keyframe_request;
pub mod ours;
pub mod pacer;
pub mod packet;
pub mod rtpmunger;
pub mod send_clock;
pub mod streamallocator;
pub mod streamtracker;
pub mod streamtrackermanager;
pub mod utils;
pub mod videolayerselector;
