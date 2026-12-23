// The test clock's `advanceScheduledJobs` for the demo transport: one entry per job kind the demo runs.
import { advanceReminderClock } from './calendarReminders';
import { advanceRingTimeouts, type JobRunReport } from './callsJobs';
import { runCloserJobs } from './callsClosers';
import { runBlobChecks } from './multipartVerify';
import type { DemoStore } from './store';

export function runScheduledJobs(
  store: DemoStore,
  body: { orgId: string; advanceSeconds?: number; kind?: string }
): JobRunReport | Promise<JobRunReport> {
  if (body.kind === 'blobs.verify') {
    return runBlobChecks(store, body.orgId);
  }
  if (body.kind === 'meetings.reap') {
    return store.meetings.advanceReap(body.orgId, body.advanceSeconds ?? 0);
  }
  if (body.kind === 'calls.ring_timeout') {
    return advanceRingTimeouts(store, body.orgId, body.advanceSeconds ?? 0);
  }
  if (body.kind === 'calls.contact_closed' || body.kind === 'calls.member_deactivated') {
    return runCloserJobs(store, body.orgId, body.kind, body.advanceSeconds ?? 0);
  }
  if (body.kind === 'calendar.reminder') {
    return advanceReminderClock(store, body.orgId, body.advanceSeconds ?? 0);
  }
  return { processed: 0, succeeded: 0, failed: 0, retried: 0 };
}
