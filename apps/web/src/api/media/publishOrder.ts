/**
 * Announces the tracks of one kind one after the other: a second video, or a second sound, is
 * announced once the server has confirmed the first. The client's own publish call can return
 * earlier than that.
 *
 * The sign is the server's own list of this person's tracks: a confirmed track is in it with its
 * media section, a track that is only announced is not.
 *
 * The client's `publish` is where every start of a track sends its announcement: camera,
 * microphone, a share with its sound, and the tracks that a new connection publishes again. The
 * capture is already running by then, so the browser's own questions come without delay.
 *
 * This file names no LiveKit types, for the reason given in screenShareConfig.ts.
 */

/** Longest wait, counted from the first track's announcement. After it the second track starts anyway. */
export const MEDIA_CONFIRM_CAP_MS = 4000;
export const MEDIA_CONFIRM_POLL_MS = 50;

interface OutgoingTrack {
  kind: string;
  mediaStreamTrack: { id: string; readyState?: string };
  sender?: unknown;
}

type Publish = (track: OutgoingTrack, ...rest: unknown[]) => Promise<{ trackSid: string }>;

/** The parts of the client's room this needs. `publish` and `participantInfo` are not in the client's public types. */
interface PublishingRoom {
  localParticipant: { publish?: Publish; participantInfo?: { tracks?: { sid: string; mid: string }[] } };
  engine?: { pcManager?: { publisher?: { getLocalDescription?(): { sdp?: string } | null | undefined } } };
}

interface Announcement {
  track: OutgoingTrack;
  id: string;
  at: number;
  /** The server's id of the track, known once the publish call has returned. */
  sid?: string;
  failed: boolean;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function publishTracksInOrder(room: object): void {
  const { localParticipant: participant } = room as PublishingRoom;
  const publish = participant.publish?.bind(participant);
  if (!publish) return;
  const latest = new Map<string, Promise<Announcement>>();

  // An offer that names the track by its announced id is confirmation enough, so nobody waits then.
  const offerNamesTrack = (id: string): boolean =>
    Boolean((room as PublishingRoom).engine?.pcManager?.publisher?.getLocalDescription?.()?.sdp?.includes(id));

  const serverLists = (sid: string | undefined): boolean =>
    sid !== undefined && Boolean(participant.participantInfo?.tracks?.some((track) => track.sid === sid && track.mid !== ''));

  const untilConfirmed = async (first: Announcement): Promise<void> => {
    while (Date.now() - first.at < MEDIA_CONFIRM_CAP_MS) {
      const takenBack = first.sid !== undefined && !first.track.sender;
      if (first.failed || takenBack || offerNamesTrack(first.id) || serverLists(first.sid)) return;
      await pause(MEDIA_CONFIRM_POLL_MS);
    }
  };

  participant.publish = async (track, ...rest) => {
    const before = latest.get(track.kind);
    let announce!: (announcement: Announcement) => void;
    latest.set(track.kind, new Promise((resolve) => (announce = resolve)));
    // A look that throws must not hold this track, nor the next one, which waits for this announcement.
    if (before) await untilConfirmed(await before).catch(() => undefined);
    const own: Announcement = { track, id: track.mediaStreamTrack.id, at: Date.now(), failed: false };
    announce(own);
    try {
      // The person can stop a share in the browser while it waits. Announced now, it would never send.
      if (before && track.mediaStreamTrack.readyState === 'ended') throw new Error('the track ended before it was published');
      const publication = await publish(track, ...rest);
      own.sid = publication.trackSid;
      return publication;
    } catch (error) {
      own.failed = true;
      throw error;
    }
  };
}
