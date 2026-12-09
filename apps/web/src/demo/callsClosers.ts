// The `calls.contact_closed` and `calls.member_deactivated` jobs of the demo (crates/achilles-meetings/src/calls/
// closers.rs). A block or a removal of an accepted contact queues the first. A deactivation queues the second
// twice: once now, and once 15 s later for a call start that read the member as active before the deactivation.
// The test clock runs them through `runCloserJobs`; a job that finds two candidates queues itself again.
import { extDmKey } from './chatStore';
import { endCall } from './callsEnd';
import { publishUpdatedTo, publishUpdatedToMembers } from './callsEvents';
import { findCallParticipant, type CallRecord, type CloserJob, type PersonKey } from './callsStore';
import { pairAccepted, pairBlocked, samePerson } from './callsContactPairs';
import { revokeCallPerson, settleCallAfterDeparture } from './callsLifecycle';
import type { JobRunReport } from './callsJobs';
import type { DemoStore } from './store';
import { randomUuid } from '../lib/randomUuid';

export type CloserKind = CloserJob['kind'];

const DEACTIVATION_FOLLOW_UP_MS = 15_000;

/** Queues `calls.contact_closed` under the org of `a`, the caller who blocked or removed the contact. */
export function queueContactClosed(store: DemoStore, a: PersonKey, b: PersonKey): void {
  store.calls.closerJobs.push({
    id: randomUuid(),
    orgId: a.orgId,
    runAtMs: Date.now(),
    kind: 'calls.contact_closed',
    a,
    b,
    closedAtMs: Date.now(),
  });
}

/** Queues `calls.member_deactivated` under the member's org: once now, and once more 15 s later. */
export function queueMemberDeactivated(store: DemoStore, orgId: string, userId: string): void {
  const now = Date.now();
  for (const runAtMs of [now, now + DEACTIVATION_FOLLOW_UP_MS]) {
    store.calls.closerJobs.push({
      id: randomUuid(),
      orgId,
      runAtMs,
      kind: 'calls.member_deactivated',
      person: { orgId, userId },
    });
  }
}

/**
 * Runs every job of `kind` queued under `orgId` that is due within `advanceSeconds`, as the sweeper does. A job
 * that queues another one runs it in the same pass.
 */
export function runCloserJobs(store: DemoStore, orgId: string, kind: CloserKind, advanceSeconds: number): JobRunReport {
  const seconds = Number.isFinite(advanceSeconds) ? Math.max(0, advanceSeconds) : 0;
  const dueBy = Date.now() + Math.round(seconds * 1000);
  let processed = 0;
  for (;;) {
    const index = store.calls.closerJobs.findIndex((j) => j.orgId === orgId && j.kind === kind && j.runAtMs <= dueBy);
    if (index < 0) break;
    const [job] = store.calls.closerJobs.splice(index, 1);
    if (job.kind === 'calls.contact_closed') runContactClosed(store, job);
    else runMemberDeactivated(store, job);
    processed += 1;
  }
  return { processed, succeeded: processed, failed: 0, retried: 0 };
}

type ContactClosedJob = Extract<CloserJob, { kind: 'calls.contact_closed' }>;
type MemberDeactivatedJob = Extract<CloserJob, { kind: 'calls.member_deactivated' }>;

function byId(x: CallRecord, y: CallRecord): number {
  return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
}

/** Handles at most one live call of a closed pair. Nothing runs once the pair is accepted on both sides again. */
function runContactClosed(store: DemoStore, job: ContactClosedJob): void {
  const { a, b } = job;
  if (pairAccepted(store, a, b)) return;

  const candidates = contactClosedCandidates(store, job);
  const [first] = candidates;
  if (!first) return;
  if (candidates.length === 2) {
    store.calls.closerJobs.push({ ...job, id: randomUuid(), runAtMs: Date.now() });
  }

  if (first.scope === 'direct') {
    endCall(store, first, 'conversation_closed', { aggregate: true });
  } else {
    closeGroupContact(store, first, a, b);
  }
}

/**
 * Up to two live calls the job clears: the pair's ext_dm call, or a live external group call that one of the
 * pair started while the other still rings. Unless the pair is blocked, a group call created after the close
 * is left alone, because a removed contact may be rung in a group again.
 */
function contactClosedCandidates(store: DemoStore, job: ContactClosedJob): CallRecord[] {
  const { a, b } = job;
  const blocked = pairBlocked(store, a, b);
  const dmKey = extDmKey(a.orgId, a.userId, b.orgId, b.userId);
  const found: CallRecord[] = [];
  for (const call of store.calls.calls.values()) {
    if (call.state === 'ended') continue;
    const conv = store.chat.conversations.get(call.conversationId);
    if (!conv) continue;
    if (conv.kind === 'ext_dm' && conv.dmKey === dmKey) {
      found.push(call);
      continue;
    }
    const bothOnConversation =
      conv.members.some((m) => samePerson(m, a)) && conv.members.some((m) => samePerson(m, b));
    const createdBeforeClose = Date.parse(call.createdAt) <= job.closedAtMs;
    if (
      conv.kind === 'channel' &&
      conv.isExternal &&
      (blocked || createdBeforeClose) &&
      bothOnConversation &&
      pairRingsCall(call, a, b)
    ) {
      found.push(call);
    }
  }
  return found.sort(byId).slice(0, 2);
}

/** True when one of the pair started the call and the other still rings on it. */
function pairRingsCall(call: CallRecord, a: PersonKey, b: PersonKey): boolean {
  const initiator = { orgId: call.orgId, userId: call.initiatorId };
  const ringing = (p: PersonKey) =>
    call.participants.some((row) => row.state === 'ringing' && samePerson(row, p));
  return (samePerson(initiator, a) && ringing(b)) || (samePerson(initiator, b) && ringing(a));
}

/**
 * Stops the other person's ring on a group call one of the pair started. The call ends `cancelled` when it still
 * rings and nobody else does; otherwise the members get the updated call.
 */
function closeGroupContact(store: DemoStore, call: CallRecord, a: PersonKey, b: PersonKey): void {
  const initiator = { orgId: call.orgId, userId: call.initiatorId };
  const other = samePerson(initiator, a) ? b : samePerson(initiator, b) ? a : null;
  if (!other) return;

  const row = findCallParticipant(call, other.orgId, other.userId);
  if (!row || row.state !== 'ringing') return;
  const othersRinging = call.participants.some((p) => p.state === 'ringing' && !samePerson(p, other));
  const willEnd = call.state === 'ringing' && !othersRinging;

  revokeCallPerson(store, call, other.orgId, other.userId);
  if (willEnd) {
    endCall(store, call, 'cancelled', { aggregate: true });
  } else {
    publishUpdatedToMembers(store, store.chat.conversations.get(call.conversationId), call);
  }
}

/**
 * Revokes a deactivated member from one of their live calls, and clears it: a direct call ends `cancelled` while
 * ringing and `completed` once answered, a group call goes on while anyone is left.
 */
function runMemberDeactivated(store: DemoStore, job: MemberDeactivatedJob): void {
  const { person } = job;
  const member = store.findMembership(person.orgId, person.userId);
  if (!member) return;
  const user = store.users.get(person.userId);
  const deactivated = member.deactivatedAt !== null || (user !== undefined && user.status !== 'active');
  if (!deactivated) return;

  const live = [...store.calls.calls.values()]
    .filter(
      (call) =>
        call.state !== 'ended' &&
        call.participants.some(
          (p) => samePerson(p, person) && (p.state === 'ringing' || p.state === 'joined')
        )
    )
    .sort(byId)
    .slice(0, 2);
  const [call] = live;
  if (!call) return;
  if (live.length === 2) {
    store.calls.closerJobs.push({ ...job, id: randomUuid(), runAtMs: Date.now() });
  }

  const row = revokeCallPerson(store, call, person.orgId, person.userId);
  settleCallAfterDeparture(store, call);
  if (row) publishUpdatedTo(store, call, row);
}
