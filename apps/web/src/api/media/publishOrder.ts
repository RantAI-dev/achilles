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
 * turned off while it waited is not announced, and its capture stops. During a full reconnect no track goes out: it is
 * kept until the decision after it (keptTracks.ts). The sound of a share goes with its picture (sharePair.ts).
 *
 * This file names no LiveKit types, for the reason given in screenShareConfig.ts.
 */

import { followDeviceSwitches, type DeviceSwitches, type SwitchingParticipant } from './deviceSwitches';
import type { KeptTracks } from './keptTracks';
import type { SenderGate } from './senderGate';
import { createSharePair } from './sharePair';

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

interface OutgoingSender {
  replaceTrack(track: null): Promise<void>;
}

type Publication = { trackSid: string };
type Publish = (track: OutgoingTrack, ...rest: unknown[]) => Promise<Publication | undefined>;

/** The parts of the client's room this needs. `publish` and `participantInfo` are not in the client's public types. */
interface PublishingRoom {
  localParticipant: SwitchingParticipant & {
    publish?: Publish;
    unpublishTrack?(track: OutgoingTrack, stop: boolean): Promise<unknown>;
    on?(event: 'localSenderCreated', listener: (sender: OutgoingSender, track: OutgoingTrack) => void): unknown;
    on?(event: 'localTrackUnpublished', listener: (publication: { track?: OutgoingTrack }) => void): unknown;
    participantInfo?: { tracks?: { sid: string; mid: string }[] };
  };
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

interface OrderedTracks extends DeviceSwitches {
  /**
   * Asks again for the tracks on their way: one that may not go out by now leaves its sender, and is taken back once the
   * server has confirmed it.
   */
  askAgain(): void;
}

/** `mayPublish` is asked for every track, also for one that did not wait. */
export function publishTracksInOrder(room: object, mayPublish: () => boolean, kept?: KeptTracks, gate?: SenderGate): OrderedTracks {
  const { localParticipant: participant } = room as PublishingRoom;
  const publish = participant.publish?.bind(participant);
  if (!publish) return { askAgain: () => undefined, isOff: () => false, isSwitching: () => false };
  const latest = new Map<string, Promise<Announcement>>();
  const askAgain = (): void => { for (const [track, sender] of onTheirWay) emptyUnwanted(sender, track); };
  const devices = followDeviceSwitches(participant, kept, {
    gate, onOff: askAgain, unpublish: (track) => participant.unpublishTrack?.(track as OutgoingTrack, true),
  });
  const isTurnedOff = devices.isOff;
  const emptied = new WeakSet<OutgoingTrack>();
  const onTheirWay = new Map<OutgoingTrack, OutgoingSender>();
  const withoutPicture = new WeakSet<OutgoingTrack>();
  const share = createSharePair<OutgoingTrack>((sound) => {
    withoutPicture.add(sound);
    kept?.forget(sound);
    sound.stop();
    void participant.unpublishTrack?.(sound, true).catch(() => undefined);
  });
  kept?.onGone(share.gone);
  // The client takes a share back by itself when the browser ends it, one track at a time.
  participant.on?.('localTrackUnpublished', ({ track }) => {
    if (track?.mediaStreamTrack.readyState === 'ended') share.gone(track);
  });

  // A muted track sends nothing. It goes out, so that it can be turned on later without a new capture.
  const isWanted = (track: OutgoingTrack): boolean =>
    !withoutPicture.has(track) && (track.isMuted === true || (!isTurnedOff(track.source) && mayPublish()));
  const mayGoOut = (track: OutgoingTrack): boolean => !kept?.isWaiting() && isWanted(track);
  /** Whether a track that does not go out now can still do so later. The decision after a reconnect tells about the page. */
  const mayStay = (track: OutgoingTrack): boolean =>
    kept !== undefined && !withoutPicture.has(track) && (kept.isWaiting() ? track.isMuted === true || !isTurnedOff(track.source) : isWanted(track));

  // The client can create the sender long after it was asked to publish. An empty sender sends nothing until it is gone.
  const emptyUnwanted = (sender: OutgoingSender, track: OutgoingTrack): void => {
    if (mayGoOut(track)) return;
    emptied.add(track);
    void sender.replaceTrack(null).catch(() => undefined);
  };
  participant.on?.('localSenderCreated', (sender, track) => {
    onTheirWay.set(track, sender);
    emptyUnwanted(sender, track);
  });

  const takeBack = (track: OutgoingTrack, options: unknown): void => {
    const stays = mayStay(track);
    const gone = Promise.resolve(participant.unpublishTrack?.(track, !stays)).catch(() => undefined);
    if (stays) kept!.keep(track, options, gone);
    else share.gone(track);
  };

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
    share.follow(track);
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
        if (!ended && mayStay(track)) kept!.keep(track, rest[0]);
        else {
          track.stop();
          share.gone(track);
        }
        // A call that turns the device off looks for a publish on its way every 20 ms, for ten seconds.
        await pause(MEDIA_CONFIRM_POLL_MS);
        return undefined;
      }
      announce(own);
      emptied.delete(track);
      const publication = await publish(track, ...rest);
      own.sid = publication?.trackSid;
      // What was turned off, or cut off, while the server had not confirmed it yet is taken back at once.
      if (emptied.has(track) || !mayGoOut(track)) takeBack(track, rest[0]);
      return publication;
    } catch (error) {
      own.failed = true;
      announce(own);
      // A cut ends a publication that the server has not confirmed. The track goes out after the reconnect instead.
      if (!kept?.isWaiting() || !mayStay(track)) throw error;
      kept.keep(track, rest[0]);
      return undefined;
    } finally {
      onTheirWay.delete(track);
    }
  };

  return { ...devices, askAgain };
}
