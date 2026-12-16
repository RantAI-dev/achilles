import { useEffect, useState, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { voiceFilename } from '../../../lib/voiceMessage';
import { fitPeaks } from './voicePeaks';
import { stopVoice } from './voicePlayer';

/** `hold`: a finger is on the mic. `locked`: hands free. `review`: stopped, not sent yet. */
export type VoicePhase = 'idle' | 'hold' | 'locked' | 'review';

export interface VoiceTake {
  file: File;
  url: string;
  seconds: number;
  peaks: number[];
}

/** MP4 plays everywhere, iPhones included; WebM is for browsers that cannot record MP4. */
const FORMATS = [
  { mime: 'audio/mp4;codecs=mp4a.40.2', type: 'audio/mp4', extension: 'm4a' },
  { mime: 'audio/webm;codecs=opus', type: 'audio/webm', extension: 'webm' },
  { mime: 'audio/mp4', type: 'audio/mp4', extension: 'm4a' },
  { mime: 'audio/ogg;codecs=opus', type: 'audio/ogg', extension: 'ogg' },
];
const LEVEL_MS = 90;
/** At this length the recording stops into review, well under the server's file limit. */
const MAX_SECONDS = 15 * 60;
/** A slower answer means the browser asked the person, whose finger is off the button by now. */
const ASKED_MS = 1500;

const recordingFormat = () => FORMATS.find((f) => MediaRecorder.isTypeSupported(f.mime));

export function canRecordVoice(): boolean {
  return (
    typeof MediaRecorder !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    recordingFormat() !== undefined
  );
}

/** The one recorder that has the microphone; the room and its thread each have their own composer. */
let recording: VoiceRecorder | null = null;
export const microphoneInUse = () => recording !== null;

export class VoiceRecorder {
  phase: VoicePhase = 'idle';
  /** Loudness from 0 to 1, one entry per 90 ms. */
  levels: number[] = [];
  take: VoiceTake | null = null;
  problem: 'blocked' | 'missing' | 'failed' | null = null;
  /** Changes with every update, as the snapshot React compares. */
  version = 0;

  private listeners = new Set<() => void>();
  /** Set on every start and cancel, so an answer that comes late for an old recording is dropped. */
  private run = {};
  private asking = false;
  private released = false;
  private startedAt = 0;
  private stream: MediaStream | null = null;
  private media: MediaRecorder | null = null;
  private sound: AudioContext | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private chunks: Blob[] = [];
  private stopped: Promise<void> = Promise.resolve();

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  private changed(): void {
    this.version += 1;
    this.listeners.forEach((l) => l());
  }

  get seconds(): number {
    if (this.take) return this.take.seconds;
    return this.phase === 'idle' ? 0 : (performance.now() - this.startedAt) / 1000;
  }

  async start(hold: boolean): Promise<void> {
    if (this.phase !== 'idle' || this.asking) return;
    // Only one microphone: a recording in the other composer waits there to be sent or deleted.
    if (recording?.asking) recording.cancel();
    else void recording?.review();
    recording = this;
    stopVoice();
    const run = (this.run = {});
    this.asking = true;
    this.released = !hold;
    this.problem = null;
    this.changed();

    // Made inside the press: iOS keeps a context made later silent.
    const sound = typeof AudioContext === 'undefined' ? null : new AudioContext();
    const askedAt = performance.now();
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      void sound?.close();
      if (this.run !== run) return;
      this.asking = false;
      this.letGo();
      this.problem = err instanceof Error && err.name === 'NotFoundError' ? 'missing' : 'blocked';
      this.changed();
      return;
    }
    if (this.run !== run) {
      stream.getTracks().forEach((t) => t.stop());
      void sound?.close();
      return;
    }

    this.asking = false;
    this.stream = stream;
    this.sound = sound;
    this.chunks = [];
    this.levels = [];
    try {
      const media = new MediaRecorder(stream, { mimeType: recordingFormat()!.mime });
      this.media = media;
      media.ondataavailable = (e) => {
        if (e.data.size > 0) this.chunks.push(e.data);
      };
      // Listening from the start: a lost microphone stops the recorder without being asked to.
      this.stopped = new Promise((resolve) => {
        media.onstop = () => resolve();
      });
      media.start(250);
      this.startedAt = performance.now();
      this.measure();
    } catch {
      this.letGo();
      this.problem = 'failed';
      this.changed();
      return;
    }
    // A phone call or an unplugged headset ends the track; what was said is kept for review.
    stream.getAudioTracks()[0]?.addEventListener('ended', () => {
      if (this.run === run) void this.review();
    });
    this.phase = this.released || performance.now() - askedAt > ASKED_MS ? 'locked' : 'hold';
    this.changed();
  }

  private measure(): void {
    const analyser = this.sound?.createAnalyser();
    if (analyser && this.sound && this.stream) {
      void this.sound.resume?.();
      analyser.fftSize = 1024;
      this.sound.createMediaStreamSource(this.stream).connect(analyser);
    }
    const wave = new Float32Array(1024);
    this.timer = setInterval(() => {
      analyser?.getFloatTimeDomainData(wave);
      const loud = Math.sqrt(wave.reduce((sum, v) => sum + v * v, 0) / wave.length);
      this.levels.push(Math.min(1, loud * 7));
      if (this.seconds >= MAX_SECONDS) void this.review();
      else this.changed();
    }, LEVEL_MS);
  }

  /** The finger is off the button; a recording that has not started yet will start hands free. */
  release(): void {
    this.released = true;
  }

  lock(): void {
    if (this.phase !== 'hold') return;
    this.phase = 'locked';
    this.changed();
  }

  /** Stops the microphone and keeps what was said. */
  private async finish(): Promise<VoiceTake | null> {
    const { run, media } = this;
    if (this.take || !media) return this.take;
    const seconds = Math.max(1, this.seconds);
    clearInterval(this.timer);
    if (media.state !== 'inactive') media.stop();
    await this.stopped;
    // Cancelled meanwhile, or a second press on Send came here first.
    if (this.run !== run || this.take) return this.run === run ? this.take : null;
    const { extension, type } = recordingFormat()!;
    const file = new File(this.chunks, voiceFilename(seconds, extension), { type });
    this.take = { file, url: URL.createObjectURL(file), seconds, peaks: fitPeaks(this.levels) };
    this.letGo();
    return this.take;
  }

  async review(): Promise<void> {
    if (this.phase !== 'hold' && this.phase !== 'locked') return;
    this.phase = 'review';
    await this.finish();
    this.changed();
  }

  /** Ends the recording and hands it over to be sent. */
  async send(): Promise<VoiceTake | null> {
    const take = await this.finish();
    // A second press on Send finds the take gone, so nothing goes out twice.
    if (!take || this.take !== take) return null;
    URL.revokeObjectURL(take.url);
    this.take = null;
    this.clear();
    return take;
  }

  cancel(): void {
    if (this.take) URL.revokeObjectURL(this.take.url);
    this.take = null;
    this.letGo();
    this.clear();
  }

  dismissProblem(): void {
    this.problem = null;
    this.changed();
  }

  private clear(): void {
    this.run = {};
    this.asking = false;
    this.phase = 'idle';
    this.levels = [];
    this.changed();
  }

  /** Releases the microphone, so the browser's recording mark goes away. */
  private letGo(): void {
    clearInterval(this.timer);
    if (this.media && this.media.state !== 'inactive') {
      this.media.onstop = null;
      this.media.stop();
    }
    this.stream?.getTracks().forEach((t) => t.stop());
    if (this.sound && this.sound.state !== 'closed') void this.sound.close();
    this.media = null;
    this.stream = null;
    this.sound = null;
    if (recording === this) recording = null;
  }
}

/** One recorder for one composer; leaving `scope` (the room or the thread) drops the recording. */
export function useVoiceRecorder(scope: string): VoiceRecorder {
  const [recorder] = useState(() => new VoiceRecorder());
  useEffect(
    () => () => {
      // Leaving drops what was said, so say so, as every other way of deleting it does.
      const kept = recorder.phase === 'locked' || recorder.phase === 'review';
      recorder.cancel();
      if (kept) toast('Recording deleted', { duration: 1800 });
    },
    [recorder, scope]
  );
  return recorder;
}

/** Follows the recorder; with `read` a component renders only when that value changes. */
export function useRecorder<T>(recorder: VoiceRecorder, read: (r: VoiceRecorder) => T): T {
  return useSyncExternalStore(
    recorder.subscribe,
    () => read(recorder),
    () => read(recorder)
  );
}
