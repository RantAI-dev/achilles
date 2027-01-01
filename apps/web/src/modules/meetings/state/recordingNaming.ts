// When the server last named a recording. A later join, or a room that stopped and records again, makes that word old.
const namedSeqs = new Map<string, number>();
// When a word of the server itself last said `isOptIn` true. A word without the value says nothing about it.
const optInSeqs = new Map<string, number>();
const joins = new Map<string, { seq: number; namesNone: boolean }>();

const meetingKey = (epoch: number, meetingId: string): string => `${epoch}:${meetingId}`;
const recordingKey = (epoch: number, meetingId: string, recordingId: string): string => `${meetingKey(epoch, meetingId)}|${recordingId}`;

/** What the server says of the recorder of one recording. */
export interface RecorderAnswers {
  /** The page offers to take an answer back. */
  isConsentEnforced?: boolean;
  /** Only who chose Stay is in the recording, so the notice leaves the devices on. */
  isOptIn?: boolean;
}

const keptValue = (newer: boolean | undefined, older: boolean | undefined): boolean | undefined =>
  newer === false || older === false ? false : (newer ?? older);

/**
 * What holds of two words about one recording. `false` does for the rest of it: a word after it can be an older one, or
 * that of an older program. A word can also leave a value out.
 */
export const keptAnswers = (newer: RecorderAnswers, older: RecorderAnswers): RecorderAnswers => ({
  isConsentEnforced: keptValue(newer.isConsentEnforced, older.isConsentEnforced),
  isOptIn: keptValue(newer.isOptIn, older.isOptIn),
});

/** `seq` is on the shared clock: when an event arrived, or when a fetch was asked for. */
export function noteNamed(epoch: number, meetingId: string, said: { id: string; isOptIn?: boolean }, seq: number): void {
  const key = recordingKey(epoch, meetingId, said.id);
  namedSeqs.set(key, Math.max(seq, namedSeqs.get(key) ?? 0));
  if (said.isOptIn === true) optInSeqs.set(key, Math.max(seq, optInSeqs.get(key) ?? 0));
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
export function isSaidOptInSince(epoch: number, meetingId: string, recordingId: string, outdatedSeq: number | null): boolean {
  const said = optInSeqs.get(recordingKey(epoch, meetingId, recordingId)) ?? 0;
  return said >= Math.max(joins.get(meetingKey(epoch, meetingId))?.seq ?? 0, outdatedSeq ?? 0);
}

export function clearNaming(): void {
  namedSeqs.clear();
  optInSeqs.clear();
  joins.clear();
}
