#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! PostgreSQL tests for achilles-meetings (W3-5, W3-6). scripts/contract.sh runs them with `pg-tests`.

#[path = "postgres/calendar_notice.rs"]
mod calendar_notice;
#[path = "postgres/calendar_notice_lock_wait.rs"]
mod calendar_notice_lock_wait;
#[path = "postgres/calendar_notice_races.rs"]
mod calendar_notice_races;
#[path = "postgres/calendar_notice_recovery.rs"]
mod calendar_notice_recovery;
#[path = "postgres/calendar_notice_support.rs"]
mod calendar_notice_support;
#[path = "postgres/calendar_notice_writers.rs"]
mod calendar_notice_writers;
#[path = "postgres/calls_jobs_and_hooks.rs"]
mod calls_jobs_and_hooks;
#[path = "postgres/calls_service.rs"]
mod calls_service;
#[path = "postgres/cancel_live.rs"]
mod cancel_live;
#[path = "postgres/cancel_live_race.rs"]
mod cancel_live_race;
#[path = "postgres/chat_switch.rs"]
mod chat_switch;
#[path = "postgres/conference.rs"]
mod conference;
#[path = "postgres/event_cancelled_reason.rs"]
mod event_cancelled_reason;
#[path = "postgres/guest_organizer.rs"]
mod guest_organizer;
#[path = "postgres/host_controls.rs"]
mod host_controls;
#[path = "postgres/invite.rs"]
mod invite;
#[path = "postgres/leftover_repair.rs"]
mod leftover_repair;
#[path = "postgres/message_failover.rs"]
mod message_failover;
#[path = "postgres/message_outbox.rs"]
mod message_outbox;
#[path = "postgres/messages_list.rs"]
mod messages_list;
#[path = "postgres/messages_races.rs"]
mod messages_races;
#[path = "postgres/messages_send.rs"]
mod messages_send;
#[path = "postgres/occurrence_join.rs"]
mod occurrence_join;
#[path = "postgres/occurrence_own_meeting.rs"]
mod occurrence_own_meeting;
#[path = "postgres/occurrence_roster.rs"]
mod occurrence_roster;
#[path = "postgres/occurrence_without_meeting.rs"]
mod occurrence_without_meeting;
#[path = "postgres/outbox_wake.rs"]
mod outbox_wake;
#[path = "postgres/past_expiry.rs"]
mod past_expiry;
#[path = "../../achilles-perm/tests/support/pg.rs"]
mod pg;
#[path = "postgres/recordings_access.rs"]
mod recordings_access;
#[path = "postgres/recordings_compose.rs"]
mod recordings_compose;
#[path = "postgres/recordings_compose_other_key.rs"]
mod recordings_compose_other_key;
#[path = "postgres/recordings_compose_tries.rs"]
mod recordings_compose_tries;
#[path = "postgres/recordings_composing_delete.rs"]
mod recordings_composing_delete;
#[path = "postgres/recordings_composing_inert.rs"]
mod recordings_composing_inert;
#[path = "postgres/recordings_composing_state.rs"]
mod recordings_composing_state;
#[path = "postgres/recordings_composing_support.rs"]
mod recordings_composing_support;
#[path = "postgres/recordings_consent.rs"]
mod recordings_consent;
#[path = "postgres/recordings_consent_recorder.rs"]
mod recordings_consent_recorder;
#[path = "postgres/recordings_consent_support.rs"]
mod recordings_consent_support;
#[path = "postgres/recordings_control.rs"]
mod recordings_control;
#[path = "postgres/recordings_control_locks.rs"]
mod recordings_control_locks;
#[path = "postgres/recordings_control_support.rs"]
mod recordings_control_support;
#[path = "postgres/recordings_expected_ready.rs"]
mod recordings_expected_ready;
#[path = "postgres/recordings_file_types.rs"]
mod recordings_file_types;
#[path = "postgres/recordings_hash.rs"]
mod recordings_hash;
#[path = "postgres/recordings_hash_lease.rs"]
mod recordings_hash_lease;
#[path = "postgres/recordings_hash_orphans.rs"]
mod recordings_hash_orphans;
#[path = "postgres/recordings_hash_support.rs"]
mod recordings_hash_support;
#[path = "postgres/recordings_library.rs"]
mod recordings_library;
#[path = "postgres/recordings_log_key_columns.rs"]
mod recordings_log_key_columns;
#[path = "postgres/recordings_orphan_ownership.rs"]
mod recordings_orphan_ownership;
#[path = "postgres/recordings_purge.rs"]
mod recordings_purge;
#[path = "postgres/recordings_purge_net.rs"]
mod recordings_purge_net;
#[path = "postgres/recordings_purge_support.rs"]
mod recordings_purge_support;
#[path = "postgres/recordings_races.rs"]
mod recordings_races;
#[path = "postgres/recordings_reconcile.rs"]
mod recordings_reconcile;
#[path = "postgres/recordings_reconcile_ops.rs"]
mod recordings_reconcile_ops;
#[path = "postgres/recordings_recorder_calls.rs"]
mod recordings_recorder_calls;
#[path = "postgres/recordings_rust_hash.rs"]
mod recordings_rust_hash;
#[path = "postgres/recordings_rust_reconcile.rs"]
mod recordings_rust_reconcile;
#[path = "postgres/recordings_rust_start.rs"]
mod recordings_rust_start;
#[path = "postgres/recordings_start_limits.rs"]
mod recordings_start_limits;
#[path = "postgres/recordings_start_retry.rs"]
mod recordings_start_retry;
#[path = "postgres/recordings_state.rs"]
mod recordings_state;
#[path = "postgres/recordings_support.rs"]
mod recordings_support;
#[path = "postgres/recordings_webhook.rs"]
mod recordings_webhook;
#[path = "postgres/recordings_webhook_backend.rs"]
mod recordings_webhook_backend;
#[path = "postgres/roster_frames.rs"]
mod roster_frames;
#[path = "postgres/series_end.rs"]
mod series_end;
#[path = "postgres/service_tests.rs"]
mod service_tests;
#[path = "postgres/session_records_admission.rs"]
mod session_records_admission;
#[path = "postgres/session_records_integration.rs"]
mod session_records_integration;
#[path = "postgres/session_records_lifecycle.rs"]
mod session_records_lifecycle;
#[path = "postgres/session_records_repair.rs"]
mod session_records_repair;
#[path = "postgres/status_events.rs"]
mod status_events;
#[path = "postgres/support.rs"]
mod support;
#[path = "postgres/webhook_and_jobs.rs"]
mod webhook_and_jobs;
