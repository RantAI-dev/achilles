import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';

export interface VoicePlayback {
  playing: boolean;
  /** Seconds from the start. */
  at: number;
  rate: number;
}

interface Track extends VoicePlayback {
  id: string;
  seconds: number;
  onEnd?: () => void;
}

const RATES = [1, 1.5, 2];

let track: Track | null = null;
let rate = RATES[0];
let frame = 0;
// One element for every message: iOS lets the next message start by itself only on an element the
// person already started, and two messages can never talk over each other.
let audio: HTMLAudioElement | null = null;

const listeners = new Set<() => void>();
const views = new Map<string, number>();

function show(next: Track | null): void {
  track = next;
  listeners.forEach((l) => l());
}

function finish(): void {
  const onEnd = track?.onEnd;
  stopVoice();
  onEnd?.();
}

function follow(): void {
  cancelAnimationFrame(frame);
  if (!track?.playing || !audio) return;
  const at = Math.min(audio.currentTime, track.seconds);
  if (Math.abs(at - track.at) > 0.04) show({ ...track, at });
  frame = requestAnimationFrame(follow);
}

function element(): HTMLAudioElement {
  if (audio) return audio;
  audio = new Audio();
  audio.addEventListener('ended', finish);
  // A call or another app can pause the sound without asking us.
  audio.addEventListener('pause', () => {
    if (track?.playing && !audio?.ended) show({ ...track, playing: false });
  });
  return audio;
}

/** Plays a message from where it was left, or from `at`; any other message stops. */
export function playVoice(
  voice: { id: string; url: string; seconds: number; onStart?: () => unknown; onEnd?: () => void },
  at?: number
): void {
  const sound = element();
  const resumed = track?.id === voice.id ? track : null;
  if (!resumed) {
    cancelAnimationFrame(frame);
    track = null;
    sound.src = voice.url;
  }
  const from = at ?? resumed?.at ?? 0;
  if (at !== undefined || !resumed) sound.currentTime = from;
  sound.playbackRate = rate;
  show({ id: voice.id, seconds: voice.seconds, onEnd: voice.onEnd, playing: true, at: from, rate });
  void Promise.resolve(sound.play()).then(voice.onStart, () => {
    // The browser refused to start it; the button goes back to Play so a tap can try again.
    if (track?.id === voice.id) show({ ...track, playing: false });
  });
  follow();
}

export function pauseVoice(): void {
  if (!track) return;
  show({ ...track, playing: false });
  audio?.pause();
}

export function seekVoice(at: number): void {
  if (!track || !audio) return;
  const to = Math.min(Math.max(0, at), Math.max(0, track.seconds - 0.1));
  audio.currentTime = to;
  show({ ...track, at: to });
}

export function stopVoice(): void {
  if (!track) return;
  cancelAnimationFrame(frame);
  show(null);
  audio?.pause();
}

/** 1× → 1.5× → 2×; kept for the next messages too. */
export function nextVoiceRate(): void {
  rate = RATES[(RATES.indexOf(rate) + 1) % RATES.length];
  if (audio) audio.playbackRate = rate;
  if (track) show({ ...track, rate });
}

registerStoreReset(() => {
  stopVoice();
  rate = RATES[0];
});

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

/** Whether any message in a timeline is playing. */
export const useVoicePlaying = () =>
  useSyncExternalStore(subscribe, () => track?.playing ?? false, () => false);

/**
 * The playback of one message, or `null` while it is not the current one. Once nothing shows the
 * message any more (the room was left), it stops: its sound is released with its last bubble.
 */
export function useVoicePlayback(id: string): VoicePlayback | null {
  useEffect(() => {
    views.set(id, (views.get(id) ?? 0) + 1);
    return () => {
      const left = (views.get(id) ?? 1) - 1;
      if (left > 0) views.set(id, left);
      else {
        views.delete(id);
        if (track?.id === id) stopVoice();
      }
    };
  }, [id]);
  const read = useCallback(() => (track?.id === id ? track : null), [id]);
  return useSyncExternalStore(subscribe, read, read);
}
