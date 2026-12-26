//! When the file of a `composing` recording is expected. One compose job runs at a time in the
//! whole installation, so the wait is the work ahead in that queue and then the recording's own.
//!
//! A run is taken to need as long as the recording is long. The job rows do not keep when a run
//! began, so there is nothing to measure a better rate from yet.

use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::error::MeetingError;

/// The wait is given in steps of 5 minutes, rounded up: it is not known more closely.
const STEP_MS: i64 = 5 * 60 * 1000;

/// One compose job that waits or runs.
struct Job {
    recording_id: Uuid,
    running: bool,
    attempts: i32,
    next_at_ms: i64,
    /// The recorded time that is still to be put together.
    left_ms: i64,
    /// Queued so lately that a compose worker need not have been heard from yet.
    just_queued: bool,
}

/// The queue at one moment of the database's clock.
pub(super) struct Queue {
    jobs: Vec<Job>,
    /// A compose worker renewed or finished a job in the last 5 minutes.
    worker_heard: bool,
    now_ms: i64,
}

impl Queue {
    pub(super) async fn read(conn: &mut PgConnection) -> Result<Self, MeetingError> {
        let (worker_heard, now_ms): (bool, i64) = sqlx::query_as(
            "SELECT EXISTS ( \
                 SELECT 1 FROM meeting_recording_jobs \
                 WHERE kind = 'compose' AND status IN ('running', 'done') \
                   AND updated_at > now() - interval '5 minutes' \
             ), trunc(extract(epoch FROM now()) * 1000)::bigint",
        )
        .fetch_one(&mut *conn)
        .await?;
        let rows = sqlx::query(
            "SELECT j.recording_id, j.status = 'running' AS running, j.attempts, \
                    trunc(extract(epoch FROM j.next_at) * 1000)::bigint AS next_at_ms, \
                    GREATEST(0, \
                        COALESCE( \
                            r.duration_seconds::bigint * 1000, \
                            trunc(extract(epoch FROM (r.ended_at - r.started_at)) * 1000)::bigint \
                        ) \
                        - CASE WHEN j.status = 'running' THEN COALESCE(j.progress_ms, 0) ELSE 0 END \
                    ) AS left_ms, \
                    j.created_at > now() - interval '5 minutes' AS just_queued \
             FROM meeting_recording_jobs j \
             JOIN meeting_recordings r ON r.id = j.recording_id AND r.status = 'composing' \
             WHERE j.kind = 'compose' AND j.status IN ('queued', 'running') \
               AND (j.deadline_at IS NULL OR j.deadline_at > now())",
        )
        .fetch_all(&mut *conn)
        .await?;
        let mut jobs = Vec::with_capacity(rows.len());
        for row in &rows {
            jobs.push(Job {
                recording_id: row.try_get("recording_id")?,
                running: row.try_get("running")?,
                attempts: row.try_get("attempts")?,
                next_at_ms: row.try_get("next_at_ms")?,
                left_ms: row.try_get("left_ms")?,
                just_queued: row.try_get("just_queued")?,
            });
        }
        Ok(Self {
            jobs,
            worker_heard,
            now_ms,
        })
    }

    /// When the file of `recording_id` is expected, in epoch milliseconds. `None` when it has no
    /// compose job, or no compose worker is heard from.
    pub(super) fn expected_ready_ms(&self, recording_id: Uuid) -> Option<i64> {
        let own = self
            .jobs
            .iter()
            .find(|job| job.recording_id == recording_id)?;
        if !self.worker_heard && !own.just_queued {
            return None;
        }
        let wait_ms = if own.running {
            own.left_ms
        } else {
            // A job that waits for its next try starts no earlier than that.
            let start_ms = own.next_at_ms.max(self.now_ms);
            let place = (own.attempts, own.next_at_ms, own.recording_id);
            let ahead_ms = self
                .jobs
                .iter()
                .filter(|job| job.recording_id != recording_id)
                .filter(|job| {
                    job.running
                        || (job.next_at_ms <= start_ms
                            && (job.attempts, job.next_at_ms, job.recording_id) < place)
                })
                .fold(0_i64, |sum, job| sum.saturating_add(job.left_ms));
            ahead_ms
                .max(start_ms.saturating_sub(self.now_ms))
                .saturating_add(own.left_ms)
        };
        let steps = (wait_ms.max(1).saturating_add(STEP_MS - 1) / STEP_MS).max(1);
        Some(self.now_ms.saturating_add(steps.saturating_mul(STEP_MS)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: i64 = 60 * 1000;
    const NOW: i64 = 1_000 * MINUTE;

    fn job(id: u128, running: bool, attempts: i32, next_at_ms: i64, left_ms: i64) -> Job {
        Job {
            recording_id: Uuid::from_u128(id),
            running,
            attempts,
            next_at_ms,
            left_ms,
            just_queued: false,
        }
    }

    fn wait_minutes(jobs: Vec<Job>, worker_heard: bool, id: u128) -> Option<i64> {
        let queue = Queue {
            jobs,
            worker_heard,
            now_ms: NOW,
        };
        queue
            .expected_ready_ms(Uuid::from_u128(id))
            .map(|at| (at - NOW) / MINUTE)
    }

    #[test]
    fn a_running_job_needs_what_is_left_rounded_up_to_five_minutes() {
        let running = |left| vec![job(1, true, 1, NOW, left)];
        assert_eq!(wait_minutes(running(21 * MINUTE), true, 1), Some(25));
        assert_eq!(wait_minutes(running(25 * MINUTE), true, 1), Some(25));
        assert_eq!(wait_minutes(running(25 * MINUTE + 1), true, 1), Some(30));
        // Nothing left still is not "now".
        assert_eq!(wait_minutes(running(0), true, 1), Some(5));
    }

    #[test]
    fn a_waiting_job_adds_the_running_one_and_those_before_it_in_the_queue() {
        let jobs = || {
            vec![
                job(1, true, 1, NOW, 10 * MINUTE),
                // Fewer tries go first, then the longer wait.
                job(2, false, 0, NOW - 2 * MINUTE, 7 * MINUTE),
                job(3, false, 0, NOW - MINUTE, 3 * MINUTE),
                job(4, false, 2, NOW - 3 * MINUTE, 40 * MINUTE),
                job(5, false, 0, NOW + 60 * MINUTE, 90 * MINUTE),
            ]
        };
        assert_eq!(wait_minutes(jobs(), true, 2), Some(20));
        assert_eq!(wait_minutes(jobs(), true, 3), Some(20));
        assert_eq!(wait_minutes(jobs(), true, 4), Some(60));
        // Its own next try is later than everything ahead of it.
        assert_eq!(wait_minutes(jobs(), true, 5), Some(150));
    }

    #[test]
    fn no_time_is_given_without_a_job_or_without_a_worker() {
        let jobs = || vec![job(1, false, 0, NOW, 10 * MINUTE)];
        assert_eq!(wait_minutes(jobs(), true, 9), None);
        assert_eq!(wait_minutes(jobs(), false, 1), None);
        let fresh = Job {
            just_queued: true,
            ..job(1, false, 0, NOW, 10 * MINUTE)
        };
        assert_eq!(wait_minutes(vec![fresh], false, 1), Some(10));
    }
}
