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
 * Right before the announcement the page asks once more whether the track may go out. A track that was
 * turned off while it waited is not announced, and its capture stops.
 *
 * This file names no LiveKit types, for the reason given in screenShareConfig.ts.
 */

import { followDeviceSwitches, type SwitchingParticipant } from './deviceSwitches';

/** Longest wait, counted from the first track's announcement. After it the second track starts anyway. */
export const MEDIA_CONFIRM_CAP_MS = 4000;
export const MEDIA_CONFIRM_POLL_MS = 50;

interface OutgoingTrack {
  kind: string;
  source: string;
  mediaStreamTrack: { id: string; readyState?: string };
  sender?: unknown;
  isMuted?: boolean;
  stop(): void;
}

type Publication = { trackSid: string };
type Publish = (track: OutgoingTrack, ...rest: unknown[]) => Promise<Publication | undefined>;

/** The parts of the client's room this needs. `publish` and `participantInfo` are not in the client's public types. */
interface PublishingRoom {
  localParticipant: SwitchingParticipant & { publish?: Publish; unpublishTrack?(track: OutgoingTrack): Promise<unknown>; participantInfo?: { tracks?: { sid: string; mid: string }[] } };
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

/** `mayPublish` is asked for every track, also for one that did not wait. */
export function publishTracksInOrder(room: object, mayPublish: () => boolean): void {
  const { localParticipant: participant } = room as PublishingRoom;
  const publish = participant.publish?.bind(participant);
  if (!publish) return;
  const latest = new Map<string, Promise<Announcement>>();
  const isTurnedOff = followDeviceSwitches(participant);

  // A muted track sends nothing. It goes out, so that it can be turned on later without a new capture.
  const mayGoOut = (track: OutgoingTrack): boolean => track.isMuted === true || (!isTurnedOff(track.source) && mayPublish());

  // An offer that names the track by its announced id is confirmation enough, so nobody waits then.
  const offerNamesTrack = (id: string): boolean =>
    Boolean((room as PublishingRoom).engine?.pcManager?.publisher?.getLocalDescription?.()?.sdp?.includes(id));

  const serverLists = (sid: string | undefined): boolean =>
    sid !== undefined && Boolean(participant.participantInfo?.tracks?.some((track) => track.sid === sid && track.mid !== ''));

  const untilConfirmed = async (first: Announcement, waiting: OutgoingTrack): Promise<void> => {
    while (Date.now() - first.at < MEDIA_CONFIRM_CAP_MS && mayGoOut(waiting)) {
      const takenBack = first.sid !== undefined && !first.track.sender;
      if (first.failed || takenBack || offerNamesTrack(first.id) || serverLists(first.sid)) return;
      await pause(MEDIA_CONFIRM_POLL_MS);
    }
  };

  participant.publish = async (track, ...rest) => {
    const before = latest.get(track.kind);
    let announce!: (announcement: Announcement) => void;
    latest.set(track.kind, new Promise((resolve) => (announce = resolve)));
    const first = before && (await before);
    const own: Announcement = { track, id: track.mediaStreamTrack.id, at: Date.now(), failed: false };
    try {
      // A look that throws must not hold this track, nor the next one, which waits for this announcement.
      if (first) await untilConfirmed(first, track).catch(() => undefined);
      own.at = Date.now();
      // The person can also stop a share in the browser while it waits. A muted camera has ended too.
      const ended = Boolean(first) && !track.isMuted && track.mediaStreamTrack.readyState === 'ended';
      if (ended || !mayGoOut(track)) {
        // The next one still waits for the track before this one.
        own.failed = true;
        announce(first ?? own);
        track.stop();
        // A call that turns the device off looks for a publish on its way every 20 ms, for ten seconds.
        await pause(MEDIA_CONFIRM_POLL_MS);
        return undefined;
      }
      announce(own);
      const publication = await publish(track, ...rest);
      own.sid = publication?.trackSid;
      // Sound of a share that the server confirms after the share was turned off is taken back at once.
      if (track.source === 'screen_share_audio' && !mayGoOut(track)) void participant.unpublishTrack?.(track).catch(() => undefined);
      return publication;
    } catch (error) {
      own.failed = true;
      announce(own);
      throw error;
    }
  };
}
