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
// Whether a press has already started the element; Safari lets it play later without a press.
let unlocked = false;

/** One short silent WAV, so a press can start the element before the real sound has arrived. */
const SILENCE = (() => {
  const bytes = new Uint8Array(44 + 800);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + 800, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  text(36, 'data');
  view.setUint32(40, 800, true);
  bytes.fill(0x80, 44);
  return `data:audio/wav;base64,${btoa(String.fromCharCode(...bytes))}`;
})();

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

/**
 * Call inside the press on Play when the sound has not arrived yet: iOS only lets `play()` run
 * inside a press, so the shared element is started here (silently) and the real sound follows.
 */
export function unlockVoice(): void {
  if (unlocked || track?.playing) return;
  unlocked = true;
  const sound = element();
  sound.src = SILENCE;
  void Promise.resolve(sound.play()).catch(() => {
    unlocked = false;
  });
}

/** Plays a message from where it was left, or from `at`; any other message stops. */
export function playVoice(
  voice: { id: string; url: string; seconds: number; onStart?: () => unknown; onEnd?: () => void },
  at?: number
): void {
  unlocked = true;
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
  unlocked = false;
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
