// The `calls.ring_timeout` scheduled job of the demo (crates/achilles-meetings/src/calls/jobs.rs). The
// test clock runs the job in one pass: `advanceSeconds` is added to now, as the meetings reaper does.
import { endCall } from './callsEnd';
import { notifyMissed, publishRingStopped, publishUpdatedToMembers } from './callsEvents';
import { setCallAdmission } from './callsMeeting';
import type { DemoStore } from './store';

export interface JobRunReport {
  processed: number;
  succeeded: number;
  failed: number;
  retried: number;
}

/**
 * Runs every ring timeout due within `advanceSeconds`. A ringing call ends `missed`. An answered call
 * whose rings ran out marks the callees still ringing as missed and stays active. A call that ended
 * already is skipped, so a second sweep finds nothing to do.
 */
export function advanceRingTimeouts(store: DemoStore, orgId: string, advanceSeconds: number): JobRunReport {
  const seconds = Number.isFinite(advanceSeconds) ? Math.max(0, advanceSeconds) : 0;
  const virtualNowMs = Date.now() + Math.round(seconds * 1000);
  let processed = 0;

  for (const call of [...store.calls.calls.values()]) {
    if (call.orgId !== orgId || call.state === 'ended' || call.ringExpiresAt === null) continue;
    if (Date.parse(call.ringExpiresAt) > virtualNowMs) continue;

    if (call.state === 'ringing') {
      endCall(store, call, 'missed', { aggregate: true });
      processed += 1;
      continue;
    }

    const ringing = call.participants.filter((p) => p.state === 'ringing');
    if (ringing.length === 0) continue;
    for (const person of ringing) {
      person.state = 'missed';
      publishRingStopped(store, call, person, 'missed', null);
      notifyMissed(store, call, person);
      setCallAdmission(store, call.meetingId, person, 'rejected');
    }
    call.updatedAt = store.nowIso();
    publishUpdatedToMembers(store, store.chat.conversations.get(call.conversationId), call);
    processed += 1;
  }

  return { processed, succeeded: processed, failed: 0, retried: 0 };
}
