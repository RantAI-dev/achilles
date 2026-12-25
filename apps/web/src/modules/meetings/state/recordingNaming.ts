// When the server last named a recording. A later join, or a room that stopped and records again, makes that word old.
const namedSeqs = new Map<string, number>();
// When a word of the server itself last said `isConsentEnforced` true. A word without the value says nothing about it.
const enforcedSeqs = new Map<string, number>();
const joins = new Map<string, { seq: number; namesNone: boolean }>();

const meetingKey = (epoch: number, meetingId: string): string => `${epoch}:${meetingId}`;
const recordingKey = (epoch: number, meetingId: string, recordingId: string): string => `${meetingKey(epoch, meetingId)}|${recordingId}`;

/** `seq` is on the shared clock: when an event arrived, or when a fetch was asked for. */
export function noteNamed(epoch: number, meetingId: string, said: { id: string; isConsentEnforced?: boolean }, seq: number): void {
  const key = recordingKey(epoch, meetingId, said.id);
  namedSeqs.set(key, Math.max(seq, namedSeqs.get(key) ?? 0));
  if (said.isConsentEnforced === true) enforcedSeqs.set(key, Math.max(seq, enforcedSeqs.get(key) ?? 0));
}

/** When the server last named this recording, or 0. */
export function namedAt(epoch: number, meetingId: string, recordingId: string): number {
  return namedSeqs.get(recordingKey(epoch, meetingId, recordingId)) ?? 0;
}

export function noteJoin(epoch: number, meetingId: string, askedSeq: number, namesNone: boolean): void {
  joins.set(meetingKey(epoch, meetingId), { seq: askedSeq, namesNone });
}

/** The join answer named no recording, and this one was named only before it. */
export function isOverSinceJoin(epoch: number, meetingId: string, recordingId: string | undefined): boolean {
  const join = joins.get(meetingKey(epoch, meetingId));
  if (!join?.namesNone || !recordingId) return false;
  const named = namedSeqs.get(recordingKey(epoch, meetingId, recordingId));
  return named !== undefined && named < join.seq;
}

/** The server has said so since the join and since `outdatedSeq`, when the room stopped before it recorded again. */
export function isSaidEnforcedSince(epoch: number, meetingId: string, recordingId: string, outdatedSeq: number | null): boolean {
  const said = enforcedSeqs.get(recordingKey(epoch, meetingId, recordingId)) ?? 0;
  return said >= Math.max(joins.get(meetingKey(epoch, meetingId))?.seq ?? 0, outdatedSeq ?? 0);
}

export function clearNaming(): void {
  namedSeqs.clear();
  enforcedSeqs.clear();
  joins.clear();
}
