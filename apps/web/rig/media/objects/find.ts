/**
 * The two marks in decoded media: a patch of magenta in a picture and a 1000 Hz tone in sound. Both
 * lean towards finding: a false hit costs a look, a missed one makes a clean result worthless.
 */

/** One decoded picture, 4:2:0 as the codecs hold it. */
export interface Picture {
  width: number;
  height: number;
  u: Uint8Array;
  v: Uint8Array;
}

/**
 * Chroma of `#ff00ff` is near (202, 222) with BT.601 and (214, 230) with BT.709, and a little over
 * (200, 212) when the two are mixed up on the way. A tile counts when 3 of 4 samples are past both
 * limits. A weaker magenta such as `#e619e6`, which colourful test pictures draw, stays below.
 */
const MIN_U = 190;
const MIN_V = 211;
/** Edge of a block in chroma samples; a tile is 2 by 2 blocks, so 16 by 16 pixels, every 8 pixels. */
const BLOCK = 4;
const TILE_HITS = (BLOCK * 2) ** 2 * 0.75;

export function hasMagenta({ width, height, u, v }: Picture): boolean {
  const w = (width + 1) >> 1;
  const h = (height + 1) >> 1;
  const columns = Math.ceil(w / BLOCK);
  let above = new Uint8Array(columns);
  let here = new Uint8Array(columns);
  for (let top = 0; top < h; top += BLOCK) {
    here.fill(0);
    for (let y = top; y < Math.min(top + BLOCK, h); y++) {
      for (let x = 0; x < w; x++) {
        if (u[y * w + x]! >= MIN_U && v[y * w + x]! >= MIN_V) here[(x / BLOCK) | 0]!++;
      }
    }
    for (let i = 1; i < columns; i++) if (above[i - 1]! + above[i]! + here[i - 1]! + here[i]! >= TILE_HITS) return true;
    [above, here] = [here, above];
  }
  return false;
}

export const TONE_HZ = 1000;

interface Pass {
  /** Window and step, in seconds. */
  window: number;
  hop: number;
  /** Distance of the two frequencies the tone has to stand out from. */
  beside: number;
  /** How many times the power of the louder neighbour the tone needs. */
  lead: number;
  /** Lowest amplitude of the tone, 1 being full scale. */
  floor: number;
  /** Lowest share of the energy of the window the tone holds. */
  share: number;
  /** Windows in a row. */
  run: number;
}

/** A short, loud burst: 40 ms. */
const BURST: Pass = { window: 0.032, hop: 0.004, beside: 100, lead: 12, floor: 0.04, share: 0.2, run: 2 };
/** A weak tone that lasts, as under other voices: its narrow line is told from the splatter of theirs. */
const HELD: Pass = { window: 0.128, hop: 0.016, beside: 40, lead: 6, floor: 0.002, share: 0, run: 12 };

function power(samples: Float32Array, from: number, window: Float64Array, rate: number, hz: number): number {
  const coefficient = 2 * Math.cos((2 * Math.PI * hz) / rate);
  let last = 0;
  let before = 0;
  for (let i = 0; i < window.length; i++) {
    const next = samples[from + i]! * window[i]! + coefficient * last - before;
    before = last;
    last = next;
  }
  return last * last + before * before - coefficient * last * before;
}

function runPass(samples: Float32Array, rate: number, pass: Pass, found: Set<number>): void {
  const length = Math.round(pass.window * rate);
  const step = Math.round(pass.hop * rate);
  const window = Float64Array.from({ length }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / length));
  let run: number[] = [];
  const close = (): void => {
    if (run.length >= pass.run) for (const at of run) found.add(at);
    run = [];
  };
  for (let from = 0; from + length <= samples.length; from += step) {
    const tone = power(samples, from, window, rate, TONE_HZ);
    // A sine of amplitude `a` has a power of (a * length / 4) squared under this window.
    const amplitude = (4 * Math.sqrt(Math.max(tone, 0))) / length;
    let energy = 0;
    if (pass.share > 0 && amplitude >= pass.floor) for (let i = 0; i < length; i++) energy += samples[from + i]! ** 2;
    const stands =
      amplitude >= pass.floor &&
      (amplitude * amplitude) / 2 >= pass.share * (energy / length) &&
      tone >= pass.lead * power(samples, from, window, rate, TONE_HZ - pass.beside) &&
      tone >= pass.lead * power(samples, from, window, rate, TONE_HZ + pass.beside);
    if (stands) run.push(from + (length >> 1));
    else close();
  }
  close();
}

/** The sample positions where the tone was heard, in order. */
export function findTone(samples: Float32Array, rate: number): number[] {
  const found = new Set<number>();
  runPass(samples, rate, BURST, found);
  runPass(samples, rate, HELD, found);
  return [...found].sort((a, b) => a - b);
}
