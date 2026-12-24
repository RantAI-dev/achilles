/**
 * The test sound: one of 16 tones every 60 ms, in an order in which any three symbols occur once.
 * The page runs this inside an `AudioWorklet`, so this file imports nothing, and `melodySample` and
 * `detectSymbol` allocate nothing.
 */

export const SYMBOL_MS = 60;
export const SYMBOL_COUNT = 16;
export const SEQUENCE_LENGTH = SYMBOL_COUNT ** 3;
/** Person `p` starts at position `p * PERSON_STEP`. */
export const PERSON_STEP = 128;
export const PERSON_COUNT = 32;
/** `detectSymbol` expects a window of this length. */
export const WINDOW_MS = 10;

const AMPLITUDE = 0.5;
const FADE_SECONDS = 0.002;
const QUIET_RMS = 0.01;
/** Part of the energy of a window that the winning frequency has to hold. */
const CLEAR_SHARE = 0.4;
const CLEAR_LEAD = 2;

// 600 to 3800 Hz in steps of 200. 1000 Hz belongs to the marker case.
const FREQUENCIES = [
  600, 800, 1200, 1400, 1600, 1800, 2000, 2200, 2400, 2600, 2800, 3000, 3200, 3400, 3600, 3800,
];

/**
 * A de Bruijn sequence as an Euler circuit over pairs of symbols. The edges are taken in a seeded
 * random order: the usual smallest-first sequence repeats one tone so often that shifts look alike.
 */
function buildSequence(): Uint8Array {
  let seed = 0x2545f491;
  const random = (below: number): number => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % below;
  };
  const nodes = SYMBOL_COUNT * SYMBOL_COUNT;
  const edges = new Uint8Array(nodes * SYMBOL_COUNT);
  for (let node = 0; node < nodes; node++) {
    const at = node * SYMBOL_COUNT;
    for (let i = 0; i < SYMBOL_COUNT; i++) edges[at + i] = i;
    for (let i = SYMBOL_COUNT - 1; i > 0; i--) {
      const j = random(i + 1);
      const kept = edges[at + i]!;
      edges[at + i] = edges[at + j]!;
      edges[at + j] = kept;
    }
  }
  const used = new Uint8Array(nodes);
  const stack = [0];
  const circuit: number[] = [];
  while (stack.length > 0) {
    const node = stack[stack.length - 1]!;
    if (used[node]! < SYMBOL_COUNT) {
      const symbol = edges[node * SYMBOL_COUNT + used[node]!]!;
      used[node] = used[node]! + 1;
      stack.push((node % SYMBOL_COUNT) * SYMBOL_COUNT + symbol);
    } else {
      circuit.push(stack.pop()!);
    }
  }
  circuit.reverse();
  return Uint8Array.from({ length: SEQUENCE_LENGTH }, (_, i) => circuit[i + 1]! % SYMBOL_COUNT);
}

const SEQUENCE = buildSequence();

export function symbolAt(person: number, index: number): number {
  const at = (person * PERSON_STEP + index) % SEQUENCE_LENGTH;
  return SEQUENCE[at < 0 ? at + SEQUENCE_LENGTH : at]!;
}

export function frequencyOf(symbol: number): number {
  return FREQUENCIES[symbol]!;
}

/** Sample `sampleIndex` counted from the start of the person's melody; silence before it. */
export function melodySample(person: number, sampleIndex: number, sampleRate: number): number {
  if (sampleIndex < 0) return 0;
  // A symbol lasts 3/50 s; kept in whole numbers so that borders do not drift.
  const perSymbol = sampleRate * 3;
  const index = Math.floor((sampleIndex * 50) / perSymbol);
  const seconds = (sampleIndex * 50 - index * perSymbol) / (50 * sampleRate);
  const edge = Math.min(seconds, SYMBOL_MS / 1000 - seconds) / FADE_SECONDS;
  const gain = edge >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * edge);
  // Every frequency runs whole cycles in one symbol, so starting each at phase 0 is continuous.
  return AMPLITUDE * gain * Math.sin(2 * Math.PI * FREQUENCIES[symbolAt(person, index)]! * seconds);
}

/** The symbol in a window of `WINDOW_MS`, or -1 when it is too quiet or no tone clearly wins. */
export function detectSymbol(samples: Float32Array, sampleRate: number): number {
  const length = samples.length;
  let energy = 0;
  for (let i = 0; i < length; i++) energy += samples[i]! * samples[i]!;
  if (!(energy > length * QUIET_RMS * QUIET_RMS)) return -1;
  let best = -1;
  let bestPower = 0;
  let secondPower = 0;
  for (let symbol = 0; symbol < SYMBOL_COUNT; symbol++) {
    const coefficient = 2 * Math.cos((2 * Math.PI * FREQUENCIES[symbol]!) / sampleRate);
    let last = 0;
    let before = 0;
    for (let i = 0; i < length; i++) {
      const next = samples[i]! + coefficient * last - before;
      before = last;
      last = next;
    }
    const power = last * last + before * before - coefficient * last * before;
    if (power > bestPower) {
      secondPower = bestPower;
      bestPower = power;
      best = symbol;
    } else if (power > secondPower) {
      secondPower = power;
    }
  }
  // A pure tone has a power of energy * length / 2.
  if (bestPower < (CLEAR_SHARE * energy * length) / 2) return -1;
  return bestPower < CLEAR_LEAD * secondPower ? -1 : best;
}

export const DELAY_MIN_MS = -200;
export const DELAY_MAX_MS = 5000;
const DELAY_STEP_MS = 5;
/** Three symbols: the shortest stretch whose place in the sequence is unique. */
const MIN_HEARD_MS = 180;
const MIN_SHARE = 0.8;
/** A second place with nearly as many hits means the sound does not say which one it is. */
const RIVAL_SHARE = 0.9;

export interface Alignment {
  person: number;
  /** Milliseconds from the sender's audio clock to the listener's ear. */
  delay: number;
  /** Share of the heard hops that agree. */
  share: number;
}

/**
 * Who is heard and how late. `symbols[i]` is what was heard in `[t + i * hop, t + (i + 1) * hop)`,
 * and `startOf` says when symbol 0 of a person left the sender, or nothing for an absent person.
 * Null when nothing fits or two places fit about equally well.
 */
export function alignMelody(
  symbols: ArrayLike<number>,
  hop: number,
  t: number,
  startOf: (person: number) => number | null | undefined,
): Alignment | null {
  const perHop = hop / DELAY_STEP_MS;
  if (!Number.isInteger(perHop)) throw new RangeError(`the hop has to be a multiple of ${DELAY_STEP_MS} ms: ${hop}`);
  const heard: number[] = [];
  for (let i = 0; i < symbols.length; i++) if (symbols[i]! >= 0) heard.push(i);
  if (heard.length * hop < MIN_HEARD_MS) return null;
  const delays = (DELAY_MAX_MS - DELAY_MIN_MS) / DELAY_STEP_MS + 1;
  const found: { person: number; hits: Uint16Array }[] = [];
  let bestHits = 0;
  let bestPerson = -1;
  let bestAt = 0;
  // Hop `i` at delay `d` always falls on step `i * perHop - d`, so each step is looked up only once.
  const played = new Int8Array(delays + symbols.length * perHop);
  for (let person = 0; person < PERSON_COUNT; person++) {
    const start = startOf(person);
    if (start === null || start === undefined) continue;
    const first = t + hop / 2 - start - DELAY_MAX_MS;
    for (let k = 0; k < played.length; k++) {
      const into = first + k * DELAY_STEP_MS;
      played[k] = into < 0 ? -1 : symbolAt(person, Math.floor(into / SYMBOL_MS));
    }
    const hits = new Uint16Array(delays);
    for (let d = 0; d < delays; d++) {
      const from = delays - 1 - d;
      let count = 0;
      for (const i of heard) if (played[from + i * perHop] === symbols[i]) count++;
      hits[d] = count;
      if (count > bestHits) {
        bestHits = count;
        bestPerson = person;
        bestAt = d;
      }
    }
    found.push({ person, hits });
  }
  const share = bestHits / heard.length;
  if (share < MIN_SHARE) return null;

  // Several neighbouring delays score the same; their middle is the unbiased one.
  const reach = SYMBOL_MS / DELAY_STEP_MS;
  let lastAt = bestAt;
  const winner = found.find((entry) => entry.person === bestPerson)!;
  for (let d = bestAt; d < delays && d <= bestAt + reach; d++) {
    if (winner.hits[d] === bestHits) lastAt = d;
  }
  const middle = (bestAt + lastAt) / 2;
  for (const { person, hits } of found) {
    for (let d = 0; d < delays; d++) {
      if (person === bestPerson && Math.abs(d - middle) <= reach) continue;
      if (hits[d]! >= bestHits * RIVAL_SHARE) return null;
    }
  }
  return { person: bestPerson, delay: DELAY_MIN_MS + middle * DELAY_STEP_MS, share };
}
