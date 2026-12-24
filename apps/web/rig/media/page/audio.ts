import type { Emit } from './emit.ts';
import { melodyStartCtx } from '../signal/anchor.ts';
import { numberOf } from '../signal/people.ts';
import { WINDOW_MS } from '../signal/melody.ts';
import type { PersonNo, Source } from '../types.ts';
import type { ClockMessage, EarMessage, TalkMessage, VoiceOptions } from './audioThread.ts';

export interface Voice {
  track: MediaStreamTrack;
  /** Off sends silence. The melody goes on underneath, so that it is in its place when it comes back. */
  talk(on: boolean): void;
  stop(): void;
}

export interface Ear {
  /** Known faults, applied to the received sound before it is measured. */
  silence(ms: number): void;
  delay(ms: number): void;
  stop(): void;
}

/** One audio clock for everything a page plays and hears. */
export async function startAudio(who: string, emit: Emit) {
  const context = new AudioContext({ sampleRate: 48_000 });
  await context.resume();
  await context.audioWorklet.addModule('/audioThread.js');
  // A node only runs while something pulls it, and nothing here may be audible.
  const sink = new GainNode(context, { gain: 0 });
  sink.connect(context.destination);

  let offset = 0;
  const clock = new AudioWorkletNode(context, 'clock');
  clock.connect(sink);
  await new Promise<void>((first) => {
    clock.port.onmessage = ({ data }: MessageEvent<ClockMessage>) => {
      offset = data.offset;
      emit({ k: 'clock', t: offset + data.ctx * 1000, who, ctx: data.ctx });
      first();
    };
  });

  return {
    /** The melody of a person, or the pulse of the marker case. */
    voice(source: Source, person: PersonNo, marker: boolean): Voice {
      const number = numberOf(person, source);
      const now = Date.now();
      const startCtx = melodyStartCtx(now, offset);
      const processorOptions: VoiceOptions = marker ? null : { number, startCtx };
      const node = new AudioWorkletNode(context, 'voice', { numberOfInputs: 0, outputChannelCount: [1], processorOptions });
      const out = new MediaStreamAudioDestinationNode(context, { channelCount: 1 });
      node.connect(out);
      if (!marker) emit({ k: 'melody-start', t: now, who, source, person: number, ctx: startCtx });
      return {
        track: out.stream.getAudioTracks()[0] as MediaStreamTrack,
        talk(on) {
          node.port.postMessage({ on } satisfies TalkMessage);
          emit({ k: 'state', t: Date.now(), who, name: 'talk', detail: { on, source } });
        },
        stop: () => node.disconnect(),
      };
    },

    ear(track: MediaStreamTrack, from: string, source: Source): Ear {
      const stream = new MediaStream([track]);
      // Chrome gives a worklet no remote sound unless an element plays the same track.
      const element = new Audio();
      element.muted = true;
      element.srcObject = stream;
      void element.play().catch((error) => {
        emit({ k: 'state', t: Date.now(), who, name: 'error', detail: { what: 'play', error: String(error) } });
      });
      const input = new MediaStreamAudioSourceNode(context, { mediaStream: stream });
      const gain = new GainNode(context);
      const late = new DelayNode(context);
      const ear = new AudioWorkletNode(context, 'ear', { channelCount: 1, channelCountMode: 'explicit' });
      input.connect(gain).connect(late).connect(ear).connect(sink);
      ear.port.onmessage = ({ data }: MessageEvent<EarMessage>) => {
        emit({ k: 'tone', t: data.t, viewer: who, from, source, hop: WINDOW_MS, symbols: data.symbols });
      };
      return {
        silence(ms) {
          const start = context.currentTime + 0.05;
          gain.gain.setValueAtTime(0, start).setValueAtTime(1, start + ms / 1000);
        },
        delay: (ms) => void late.delayTime.setValueAtTime(ms / 1000, context.currentTime),
        stop() {
          input.disconnect();
          ear.disconnect();
          ear.port.onmessage = null;
          element.srcObject = null;
        },
      };
    },
  };
}

export type PageAudio = Awaited<ReturnType<typeof startAudio>>;
