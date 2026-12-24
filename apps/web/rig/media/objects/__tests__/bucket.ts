/**
 * Made-up buckets on disk and a decoder that makes its pictures and samples up: the last byte of a
 * picture and the second of a sound packet say what is in it.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Interval } from '../across';
import { RATE, type Decoder, type FileMedia } from '../decoder';
import type { Picture } from '../find';
import type { Range, RecordingKey } from '../inputs';
import { parseLog } from '../mlog';
import type { Outcome } from '../report';
import { scan } from '../scan';
import { frame, KEY, objectName, pathOf, picture, plainLog, RECORDING, seal, sound, state, US } from './writer';

export const MARK = 1;
export const BROKEN = 0xee;
/** A packet or picture at which the made-up decoder is stopped. */
export const STOPPED = 0xdd;
/** A keyframe that decodes but is not whole. */
export const CUT = 0xcc;
/** `LEANS` shows the mark only when the keyframe before it is a `BASE`, which alone shows none. */
export const BASE = 2;
export const LEANS = 3;
export const CITA = '019b5000-0000-7000-8000-0000000000cc';
export const cita = { id: CITA, conn: 'PA_cita', name: 'Cita Lestari' };
export const FORBID = [cita.name, cita.id, cita.conn];

/** 64 by 36, grey, with a magenta patch of 16 by 16 chroma samples when marked. */
function drawn(marked: boolean): Picture {
  const u = new Uint8Array(32 * 18).fill(128);
  const v = new Uint8Array(32 * 18).fill(128);
  if (marked) {
    for (let y = 1; y < 17; y++) {
      u.fill(202, y * 32 + 3, y * 32 + 19);
      v.fill(222, y * 32 + 3, y * 32 + 19);
    }
  }
  return { width: 64, height: 36, u, v };
}

export const fake: Decoder = {
  lacks: async () => null,
  async keyframes(all) {
    return { refused: all.flatMap((data, at) => (data[10] === CUT ? [{ at, why: 'cut short' }] : [])), complete: true };
  },
  async video(frames, _width, _height, look) {
    const base = (i: number): number | undefined => frames.slice(0, i + 1).filter((data) => (data[0]! & 1) === 0).pop()?.[10];
    const marked = (i: number): boolean => frames[i]![10] === MARK || (frames[i]![10] === LEANS && base(i) === BASE);
    const stop = frames.findIndex((data) => data[10] === STOPPED);
    const good = frames.flatMap((data, i) =>
      data[10] === BROKEN || (stop >= 0 && i >= stop) ? [] : [[i, look(drawn(marked(i)))] as const]);
    return { seen: new Map(good), errors: good.length === frames.length ? [] : ['invalid data'], broken: stop < 0 ? null : 'stopped' };
  },
  async sound(packets) {
    const good = packets.flatMap((data, i) => (data[1] === BROKEN ? [] : [i]));
    const samples = new Float32Array(good.length * 320);
    good.forEach((packet, at) => {
      const hz = packets[packet]![1] === MARK ? 1000 : 800;
      for (let i = 0; i < 320; i++) samples[at * 320 + i] = 0.4 * Math.sin((2 * Math.PI * hz * (at * 320 + i)) / RATE);
    });
    return { channels: [samples], packets: good, errors: good.length === packets.length ? [] : ['invalid data'], broken: null };
  },
  async file(path) {
    const sounds: FileMedia['sounds'] = [];
    // A tone that the counted samples put at 0 s and the packets at 30 s.
    if (path.endsWith('timed.mp4')) {
      const samples = Float32Array.from({ length: RATE / 2 }, (_, i) => 0.4 * Math.sin((2 * Math.PI * 1000 * i) / RATE));
      sounds.push({ samples, secondOf: (sample) => 30 + sample / RATE });
    }
    return { marked: [], pictures: path.endsWith('hollow.mp4') ? 0 : 1, sounds, empty: [], errors: [], packets: null };
  },
};

/** One second of a worker's log: Ana speaks and is seen. */
export function second(at: number, over: { video?: number; sound?: number[]; extra?: Uint8Array[]; lost?: boolean } = {}): Buffer {
  const start = US + at * 1_000_000;
  return plainLog(
    state({ us: start }),
    ...(over.sound ?? [0, 0]).map((mark, i) => frame(1, over.lost && i === 0 ? 2 : 0, start + i * 20_000, sound(mark))),
    // Every object opens with a keyframe here; `video` is what its second picture holds.
    frame(2, 1, start + 100_000, picture(true)),
    frame(2, over.lost ? 2 : 0, start + 200_000, picture(false, over.video ?? 0)),
    ...(over.extra ?? []),
  );
}

export interface Stored {
  seq: number;
  plain: Buffer;
  /** False for an upload the database has no row for. */
  row?: boolean;
}

export interface Given {
  /** Whether the key file holds rows at all. */
  rows?: boolean;
  forbid?: string[];
  /** Further recordings of the key file, each with its rows. */
  also?: Record<string, NonNullable<RecordingKey['rows']>>;
  allowed?: Interval[];
  /** True unless allowed times are given. */
  timesNotJudged?: boolean;
  clockShiftMs?: number;
  allowLoss?: boolean;
  decoder?: Partial<Decoder>;
  expect?: Range[];
  key?: Partial<RecordingKey>;
  /** Changes to the sealed bytes after the row was taken from them. */
  files?: Record<string, Uint8Array>;
  openUploads?: Record<string, Uint8Array>;
  tamper?: (sealed: Buffer, seq: number) => Buffer;
}

export async function run(objects: Stored[], given: Given = {}): Promise<Outcome> {
  const root = mkdtempSync(join(tmpdir(), 'mrig-test-'));
  const put = (dir: string, name: string, bytes: Uint8Array): void => {
    mkdirSync(dirname(join(root, dir, name)), { recursive: true });
    writeFileSync(join(root, dir, name), bytes);
  };
  try {
    mkdirSync(join(root, 'objects'));
    mkdirSync(join(root, 'open'));
    const rows: NonNullable<RecordingKey['rows']> = [];
    for (const { seq, plain, row = true } of objects) {
      const sealed = await seal(plain, objectName(seq));
      if (row) {
        const sha256 = createHash('sha256').update(sealed).digest('hex');
        let times = { firstUs: 0, lastUs: 0 };
        try {
          times = parseLog(plain);
        } catch {
          // A log that is refused has no times to compare.
        }
        rows.push({ fence: 1, seq, bytes: sealed.length, sha256, firstUs: times.firstUs, lastUs: times.lastUs });
      }
      put('objects', pathOf(objectName(seq)), given.tamper?.(sealed, seq) ?? sealed);
    }
    for (const [name, bytes] of Object.entries(given.files ?? {})) put('objects', name, bytes);
    for (const [name, bytes] of Object.entries(given.openUploads ?? {})) put('open', name, bytes);
    const key = { ...KEY, rows: given.rows === false ? null : rows, ...given.key };
    const also = Object.entries(given.also ?? {}).map(([id, of]) => [id, { ...KEY, rows: of }] as const);
    return await scan(
      {
        objects: join(root, 'objects'),
        openUploads: given.openUploads ? join(root, 'open') : undefined,
        forbid: given.forbid ?? FORBID,
        keys: new Map([[RECORDING, key], ...also]),
        allowed: given.allowed ? new Map([[RECORDING, given.allowed]]) : undefined,
        timesNotJudged: given.timesNotJudged ?? !given.allowed,
        clockShiftMs: given.clockShiftMs,
        allowLoss: given.allowLoss,
        expect: given.expect ?? [],
      },
      { ...fake, ...given.decoder },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
