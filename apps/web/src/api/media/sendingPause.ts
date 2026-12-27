/**
 * Stops what this person's devices send, at once and without turning a device off: no mute of the
 * device, no new negotiation, and a share keeps its window. The others get no sound and no new picture
 * while anybody holds the pause.
 *
 * The gate at the senders (senderGate.ts) keeps every track in. The client's own pause of a track comes on top,
 * because it tells the server, which shows the track as muted for that time. The client ends that pause by itself when
 * a device comes back or its capture is replaced, so each such end is answered by pausing the track again. A track whose
 * publication was under way when the pause began is paused as soon as it is published.
 *
 * The client cannot start a track that is on no connection, so such a track is started when it is
 * published again. Otherwise the client would take the next pause of it for done already.
 *
 * A track that the browser does not put back on its sender is turned off (silentTracks.ts).
 */
import type { DevicesNotBack } from './mediaSession';
import { createSenderGate, type SenderGate } from './senderGate';
import { turnOffSilent } from './silentTracks';

interface PausableTrack {
  isUpstreamPaused?: boolean;
  pauseUpstream(): Promise<void>;
  resumeUpstream(): Promise<void>;
  on(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

interface PausingRoom {
  localParticipant: Parameters<typeof turnOffSilent>[0] & { trackPublications?: { values(): Iterable<{ track?: unknown }> } };
  on(event: string, listener: () => void): unknown;
}

const isPausable = (track: unknown): track is PausableTrack =>
  typeof (track as PausableTrack | undefined)?.pauseUpstream === 'function';

interface Surroundings {
  gate: SenderGate;
  /** Runs right before the tracks go back on their senders. */
  beforeResume(): void;
  /** The connection is being replaced: its senders say nothing about the tracks, which go out on the next one. */
  isReplaced(): boolean;
  /** The device of this source is off or being turned on, which looks after its sender by itself (deviceSwitches.ts). */
  isSwitching(source: string | undefined): boolean;
}

/** `events` are the client's names for "a local track was published" and "a track sends again". */
export function createSendingPause(room: object, events: { published: string; resumed: string }, around?: Surroundings) {
  const { localParticipant } = room as PausingRoom;
  const gate = around?.gate ?? createSenderGate(room);
  const holds = new Set<object>();
  const isPaused = (): boolean => holds.size > 0;
  /** The tracks the pause holds, each with what takes its listener off again. */
  const held = new Map<PausableTrack, () => void>();

  // Never fails: the gate keeps the track in, whether the client can pause it or not.
  const stop = (track: PausableTrack): Promise<void> => track.pauseUpstream().catch(() => undefined);
  const hold = (track: PausableTrack): Promise<void> => {
    if (!held.has(track)) {
      const stopAgain = () => { if (isPaused()) void stop(track); };
      track.on(events.resumed, stopAgain);
      held.set(track, () => { track.off(events.resumed, stopAgain); });
    }
    return stop(track);
  };
  const published = (): PausableTrack[] =>
    [...(localParticipant.trackPublications?.values() ?? [])].map((publication) => publication.track).filter(isPausable);
  const holdAll = async (): Promise<void> => { await Promise.all(published().map(hold)); };
  /** Tracks that were on no connection when the pause ended. One that is never published again is forgotten with its device. */
  const unstarted = new WeakSet<PausableTrack>();
  const start = async (track: PausableTrack): Promise<void> => {
    await track.resumeUpstream().catch(() => undefined);
    if (track.isUpstreamPaused) unstarted.add(track);
    else unstarted.delete(track);
  };
  (room as PausingRoom).on(events.published, () => {
    if (isPaused()) void holdAll();
    else for (const track of published()) if (unstarted.has(track)) void start(track);
  });

  return {
    /** Lasts until `resumeSending` with the same `hold`. */
    async pauseSending(hold: object): Promise<void> {
      holds.add(hold);
      gate.close();
      await holdAll();
    },
    /** Ends this hold only: sending goes on with the end of the last one. Safe to call twice, and without a pause. */
    async resumeSending(hold: object): Promise<DevicesNotBack | undefined> {
      if (!holds.delete(hold) || isPaused()) return undefined;
      around?.beforeResume();
      gate.open();
      const tracks = [...held];
      held.clear();
      // The client runs this after a pause of the same track that is still under way.
      await Promise.all(tracks.map(([track, forget]) => {
        forget();
        return start(track);
      }));
      const missing = (await gate.missing()).map(({ track }) => track).filter(({ source }) => !around?.isSwitching(source));
      if (missing.length === 0 || isPaused() || around?.isReplaced()) return undefined;
      return turnOffSilent(localParticipant, missing);
    },
    /** The session is leaving: nothing goes out from here on, whoever ends a pause after this. */
    endSending(): void {
      holds.add({});
      gate.close();
    },
  };
}
