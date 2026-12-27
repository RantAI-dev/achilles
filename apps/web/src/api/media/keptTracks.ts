/**
 * The local tracks from the start of a full reconnect until the decision after it. The client publishes them again on
 * the new connection before it reports that connection; here they wait, still capturing, and go out after the decision.
 * So a shared screen goes on without a new question of the browser.
 *
 * This file names no LiveKit types, for the reason given in screenShareConfig.ts.
 */
import type { MediaParticipantState } from './mediaSession';

export interface KeptTrack {
  source: string;
  isMuted?: boolean;
  mute?(): Promise<unknown>;
  mediaStreamTrack: { readyState?: string };
  stop(): void;
}

interface Kept {
  track: KeptTrack;
  options: unknown;
  /** Settles once the track has left the connection it was on. */
  isFree?: Promise<unknown>;
  isOff?: boolean;
}

export type KeptTracks = ReturnType<typeof createKeptTracks>;

/** `onChange` runs each time the devices to show have changed. */
export function createKeptTracks(room: object, onChange: () => void) {
  const { localParticipant } = room as { localParticipant: { publishTrack?(track: KeptTrack, options: unknown): Promise<unknown> } };
  let decision: { made: Promise<void>; make: () => void } | null = null;
  let hasEnded = false;
  let tellGone = (_track: KeptTrack): void => undefined;
  const waiting = new Map<string, Kept>();
  const comingBack = new Map<string, { kept: Kept; done: Promise<void> }>();

  const publishAgain = async (kept: Kept): Promise<void> => {
    try {
      await kept.isFree?.catch(() => undefined);
      if (goesOut(kept)) return void (await localParticipant.publishTrack?.(kept.track, kept.options));
    } catch {
      kept.track.stop();
    }
    tellGone(kept.track);
  };
  const bringBack = (kept: Kept): void => {
    const { source } = kept.track;
    const done = publishAgain(kept).then(() => {
      if (comingBack.get(source)?.done === done) comingBack.delete(source);
      onChange();
    });
    comingBack.set(source, { kept, done });
  };
  const isLive = ({ track, isOff }: Kept): boolean => !isOff && !track.isMuted && track.mediaStreamTrack.readyState !== 'ended';
  /** A muted track goes out muted, so that it can be turned on later without a new capture. */
  const goesOut = (kept: Kept): boolean => !kept.isOff && (kept.track.isMuted === true || isLive(kept));
  const stop = (source: string): void => {
    for (const kept of [waiting.get(source), comingBack.get(source)?.kept]) {
      if (!kept) continue;
      if (kept.track.isMuted && !hasEnded) {
        // It stays, to be turned on later. The client can still be turning it on, and then turns it off again.
        void kept.track.mute?.().catch(() => undefined);
        continue;
      }
      kept.isOff = true;
      kept.track.stop();
    }
  };
  const decide = (): void => {
    decision?.make();
    decision = null;
  };
  const isOn = (source: string): boolean =>
    [waiting.get(source), comingBack.get(source)?.kept].some((kept) => kept !== undefined && isLive(kept));

  return {
    begin(): void {
      if (decision) return;
      let make = (): void => undefined;
      const made = new Promise<void>((resolve) => { make = resolve; });
      decision = { made, make };
    },
    isWaiting: (): boolean => decision !== null,
    keep(track: KeptTrack, options: unknown, isFree?: Promise<unknown>): void {
      const before = waiting.get(track.source)?.track;
      if (before !== track) before?.stop();
      if (hasEnded) track.stop();
      else if (decision) waiting.set(track.source, { track, options, isFree });
      else bringBack({ track, options, isFree });
      onChange();
    },
    /** `listener` gets each kept track that does not come back. */
    onGone(listener: (track: KeptTrack) => void): void { tellGone = listener; },
    /** This track does not come back, whatever is kept for its device by now. */
    forget(track: object): void {
      for (const kept of [...waiting.values(), ...[...comingBack.values()].map((back) => back.kept)]) if (kept.track === track) kept.isOff = true;
    },
    /** The decision after the reconnect. A track that may not go out stops. */
    end(mayPublish: boolean): void {
      if (!mayPublish) [...waiting.keys()].forEach(stop);
      for (const each of waiting.values()) if (!goesOut(each)) tellGone(each.track);
      const kept = [...waiting.values()].filter(goesOut);
      waiting.clear();
      decide();
      kept.forEach(bringBack);
    },
    /** The session is over. */
    drop(): void {
      hasEnded = true;
      [...waiting.keys(), ...comingBack.keys()].forEach(stop);
      decide();
    },
    /** The person or the page turned the device off. */
    stop,
    /** What a call that turns these sources on waits for now, if anything: the decision, or their return after it. */
    pending(sources: string[], isAfterDecision: boolean): Promise<void> | undefined {
      if (hasEnded) return undefined;
      return (isAfterDecision && decision?.made) || sources.map((source) => comingBack.get(source)?.done).find(Boolean);
    },
    hasEnded: (): boolean => hasEnded,
    /** A track that waits here, or is on its way back, counts as on. */
    apply: (local: MediaParticipantState): MediaParticipantState => ({
      ...local,
      micOn: local.micOn || isOn('microphone'),
      cameraOn: local.cameraOn || isOn('camera'),
      screenSharing: local.screenSharing || isOn('screen_share'),
      screenShareAudioOn: local.screenShareAudioOn || isOn('screen_share_audio'),
    }),
  };
}
