/**
 * Stops what this person's devices send, at once and without turning a device off: no mute of the
 * device, no new negotiation, and a share keeps its window. The others get no sound and no new picture
 * until `resumeSending`, and the server shows the tracks as muted for that time.
 *
 * The client starts a stopped track again by itself when its device comes back or its capture is
 * replaced, so each such start is answered by stopping the track again. A track whose publication
 * was under way when the pause began is stopped as soon as it is published.
 *
 * A new connection publishes every track through a new sender, whatever the client remembers about a
 * pause. The question before each publish (publishOrder.ts) keeps those tracks back, not this file.
 * The client cannot start a track that is on no connection, so such a track is started when it is
 * published again. Otherwise the client would take the next pause of it for done already.
 */

interface PausableTrack {
  isUpstreamPaused?: boolean;
  pauseUpstream(): Promise<void>;
  resumeUpstream(): Promise<void>;
  on(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

interface PausingRoom {
  localParticipant: { trackPublications?: { values(): Iterable<{ track?: unknown }> } };
  on(event: string, listener: () => void): unknown;
}

const isPausable = (track: unknown): track is PausableTrack =>
  typeof (track as PausableTrack | undefined)?.pauseUpstream === 'function';

/** `events` are the client's names for "a local track was published" and "a track sends again". */
export function createSendingPause(room: object, events: { published: string; resumed: string }) {
  const { localParticipant } = room as PausingRoom;
  /** The tracks the pause holds, each with what takes its listener off again. */
  const held = new Map<PausableTrack, () => void>();
  let isPaused = false;

  // Never fails: a track that cannot be stopped must not keep the others sending.
  const stop = (track: PausableTrack): Promise<void> => track.pauseUpstream().catch(() => undefined);
  const hold = (track: PausableTrack): Promise<void> => {
    if (!held.has(track)) {
      const stopAgain = () => { if (isPaused) void stop(track); };
      track.on(events.resumed, stopAgain);
      held.set(track, () => { track.off(events.resumed, stopAgain); });
    }
    return stop(track);
  };
  const holdAll = async (): Promise<void> => {
    const tracks = [...(localParticipant.trackPublications?.values() ?? [])].map((publication) => publication.track);
    await Promise.all(tracks.filter(isPausable).map(hold));
  };
  /** Tracks that were on no connection when the pause ended. */
  const unstarted = new Set<PausableTrack>();
  const start = async (track: PausableTrack): Promise<void> => {
    await track.resumeUpstream().catch(() => undefined);
    if (track.isUpstreamPaused) unstarted.add(track);
    else unstarted.delete(track);
  };
  (room as PausingRoom).on(events.published, () => {
    if (isPaused) void holdAll();
    else for (const track of [...unstarted]) void start(track);
  });

  return {
    async pauseSending(): Promise<void> {
      isPaused = true;
      await holdAll();
    },
    /** Safe to call twice, and without a pause. The client runs it after a `pauseSending` that is still under way. */
    async resumeSending(): Promise<void> {
      isPaused = false;
      const tracks = [...held];
      held.clear();
      await Promise.all(tracks.map(([track, forget]) => {
        forget();
        return start(track);
      }));
    },
  };
}
