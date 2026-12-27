/** The parts of the page that run in the audio thread. Its `Date.now()` is the clock everything uses. */
import { detectSymbol, melodySample, WINDOW_MS } from '../signal/melody.ts';
import { pulseSample } from '../signal/pulse.ts';

declare const sampleRate: number;
declare const currentFrame: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new (options: { processorOptions: never }) => AudioWorkletProcessor): void;

const audioNow = () => (currentFrame / sampleRate) * 1000;

/**
 * `Date.now()` minus the audio clock. A block is worked on at its time or later, never earlier, so
 * the smallest value of a second is the true one.
 */
class Lead {
  private smallest = Infinity;
  see() {
    this.smallest = Math.min(this.smallest, Date.now() - audioNow());
  }
  take(): number {
    const lead = this.smallest;
    this.smallest = Infinity;
    return lead;
  }
}

export interface ClockMessage {
  /** Milliseconds to add to the audio clock. */
  offset: number;
  /** Seconds on the audio clock. */
  ctx: number;
}

class Clock extends AudioWorkletProcessor {
  private readonly lead = new Lead();
  private next = currentFrame + sampleRate;
  process(): boolean {
    this.lead.see();
    if (currentFrame >= this.next) {
      this.next += sampleRate;
      this.port.postMessage({ offset: this.lead.take(), ctx: currentFrame / sampleRate } satisfies ClockMessage);
    }
    return true;
  }
}

/** Null plays the pulse of the marker case. */
export type VoiceOptions = { number: number; startCtx: number } | null;

export interface TalkMessage {
  on: boolean;
}

class Voice extends AudioWorkletProcessor {
  private readonly melody: { number: number; startFrame: number } | null;
  private on = true;
  constructor({ processorOptions }: { processorOptions: VoiceOptions }) {
    super();
    this.port.onmessage = ({ data }: MessageEvent<TalkMessage>) => void (this.on = data.on);
    this.melody = processorOptions && {
      number: processorOptions.number,
      startFrame: Math.round(processorOptions.startCtx * sampleRate),
    };
  }
  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0]?.[0];
    if (!out || !this.on) return true;
    for (let i = 0; i < out.length; i++) {
      out[i] = this.melody
        ? melodySample(this.melody.number, currentFrame + i - this.melody.startFrame, sampleRate)
        : pulseSample(currentFrame + i, sampleRate);
    }
    return true;
  }
}

export interface EarMessage {
  /** When the first window was heard, on `Date.now()`. */
  t: number;
  symbols: number[];
}

const HOPS_PER_MESSAGE = 1000 / WINDOW_MS;

class Ear extends AudioWorkletProcessor {
  private readonly lead = new Lead();
  private readonly window = new Float32Array((sampleRate * WINDOW_MS) / 1000);
  private filled = 0;
  private symbols: number[] = [];
  private firstFrame = 0;
  process(inputs: Float32Array[][]): boolean {
    this.lead.see();
    // A track that delivers nothing has no channel at all.
    const heard = inputs[0]?.[0];
    const block = heard?.length ?? 128;
    for (let i = 0; i < block; i++) {
      if (this.filled === 0 && this.symbols.length === 0) this.firstFrame = currentFrame + i;
      this.window[this.filled++] = heard ? heard[i]! : 0;
      if (this.filled < this.window.length) continue;
      this.filled = 0;
      this.symbols.push(detectSymbol(this.window, sampleRate));
      if (this.symbols.length < HOPS_PER_MESSAGE) continue;
      const t = this.lead.take() + (this.firstFrame / sampleRate) * 1000;
      this.port.postMessage({ t, symbols: this.symbols } satisfies EarMessage);
      this.symbols = [];
      // The rest of this block belongs to the next message, which needs a value even if it is the last.
      this.lead.see();
    }
    return true;
  }
}

registerProcessor('clock', Clock);
registerProcessor('voice', Voice as never);
registerProcessor('ear', Ear);
