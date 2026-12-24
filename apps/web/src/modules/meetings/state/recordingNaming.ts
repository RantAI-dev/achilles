// When the server last named a recording. A later join, or a room that stopped and records again, makes that word old.
const namedSeqs = new Map<string, number>();
const joins = new Map<string, { seq: number; namesNone: boolean }>();

const meetingKey = (epoch: number, meetingId: string): string => `${epoch}:${meetingId}`;
const recordingKey = (epoch: number, meetingId: string, recordingId: string): string => `${meetingKey(epoch, meetingId)}|${recordingId}`;

/** `seq` is on the shared clock: when an event arrived, or when a fetch was asked for. */
export function noteNamed(epoch: number, meetingId: string, recordingId: string, seq: number): void {
  const key = recordingKey(epoch, meetingId, recordingId);
  namedSeqs.set(key, Math.max(seq, namedSeqs.get(key) ?? 0));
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

/** The server has named it since the join and since `outdatedSeq`, when the room stopped before it recorded again. */
export function isNamedSince(epoch: number, meetingId: string, recordingId: string, outdatedSeq: number | null): boolean {
  const named = namedSeqs.get(recordingKey(epoch, meetingId, recordingId)) ?? 0;
  return named >= Math.max(joins.get(meetingKey(epoch, meetingId))?.seq ?? 0, outdatedSeq ?? 0);
}

export function clearNaming(): void {
  namedSeqs.clear();
  joins.clear();
}
