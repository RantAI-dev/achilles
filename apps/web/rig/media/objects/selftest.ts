/**
 * The whole way with `ffmpeg`, by hand: a clean bucket, a steady mark and a single picture with one
 * 40 ms burst, each as raw logs and as finished files, through the command line of the scan.
 *
 *   bun rig/media/objects/selftest.ts
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ANA, BEN, cam, frame, KEY, mic, objectName, pathOf, person, plainLog, RECORDING, seal, state, US } from './__tests__/writer';
import { hiddenPicture, leadingPictures, looseLogs, skippedTone, zeroSpace } from './crafted';
import { burst, composed, FPS, mix, opus, pictures, pulses, rms, voices, vp8, type Patch } from './made';

const SECONDS = 10;
const SCAN = join(dirname(process.argv[1]!), 'scan.ts');
const root = mkdtempSync(join(tmpdir(), 'mrig-objects-'));
const marked = person('019b5000-0000-7000-8000-0000000000cc', 'PA_cita', 'Cita Lestari');
const MARKED = '019b5000-0000-7000-8000-0000000000cc';
const forbid = join(root, 'forbid.txt');
writeFileSync(forbid, `${marked.name}\n${marked.id}\n${marked.conn}\n`);
/** For a run that has to find the marks: the person who sends them may be there. */
const nobody = join(root, 'nobody.txt');
writeFileSync(nobody, '');

interface Media {
  id: string;
  who: ReturnType<typeof person>;
  pictures: Buffer[];
  packets: Buffer[];
}

const full: Patch = { x: 0, y: 0, width: 640, height: 360 };
const never = (): boolean => false;
const camera = (mark: (i: number) => boolean): Buffer[] => vp8(640, 360, pictures(640, 360, SECONDS * FPS, full, mark));
const others: Media[] = [
  { id: ANA, who: person(ANA, 'PA_ana', 'Ana Putri'), pictures: camera(never), packets: opus(voices(SECONDS, [1])) },
  { id: BEN, who: person(BEN, 'PA_ben', 'Ben Hartono'), pictures: [], packets: opus(voices(SECONDS, [2])) },
];

interface Stored {
  objects: string;
  keys: string;
  allowed: string;
}

/** Seals the objects into a bucket and writes the keys, with a row for each that has one, and who was allowed. */
async function store(name: string, logs: { plain: Buffer; row?: boolean; firstUs: number; lastUs: number }[], people = [person(ANA, 'PA_ana', 'Ana Putri')]): Promise<Stored> {
  const objects = join(root, name, 'bucket');
  const rows: object[] = [];
  for (const [seq, { plain, row = true, firstUs, lastUs }] of logs.entries()) {
    const sealed = await seal(plain, objectName(seq));
    const path = join(objects, pathOf(objectName(seq)));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, sealed);
    if (row) rows.push({ fence: 1, seq, bytes: sealed.length, sha256: createHash('sha256').update(sealed).digest('hex'), firstUs, lastUs });
  }
  const keys = join(root, name, 'keys.json');
  const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
  writeFileSync(keys, JSON.stringify({ recordings: { [RECORDING]: { masterKey: hex(KEY.master), keySalt: hex(KEY.salt), rows } } }));
  const allowed = join(root, name, 'allowed.json');
  writeFileSync(allowed, JSON.stringify({ [RECORDING]: people.map(({ id, conn }) => ({ identity: id, connectionId: conn, fromUs: US, toUs: null })) }));
  return { objects, keys, allowed };
}

/** Objects of 5 s, and the keys with their rows. */
async function bucket(name: string, people: Media[]): Promise<Stored> {
  const logs: Parameters<typeof store>[1] = [];
  const tracks = people.flatMap((p, k) => [...(p.pictures.length ? [cam(2 * k + 1, p.id)] : []), mic(2 * k + 2, p.id)]);
  for (let seq = 0; seq * 5 < SECONDS; seq++) {
    const start = US + seq * 5_000_000;
    const frames = people.flatMap((p, k) => [
      ...p.pictures.map((data, i) => ({ n: 2 * k + 1, us: US + (i * 1_000_000) / FPS, rtp: (i * 90_000) / FPS, data, flags: (data[0]! & 1) === 0 ? 1 : 0 })),
      ...p.packets.map((data, i) => ({ n: 2 * k + 2, us: US + i * 20_000, rtp: i * 960, data, flags: 0 })),
    ]).filter((f) => f.us >= start && f.us < start + 5_000_000).sort((a, b) => a.us - b.us);
    const plain = plainLog(
      state({ us: start, people: people.map((p) => p.who), tracks }),
      ...frames.map((f) => frame(f.n, f.flags, f.us, f.data, f.rtp)),
    );
    logs.push({ plain, firstUs: start, lastUs: Math.max(start, ...frames.map((f) => f.us)) });
  }
  return store(name, logs, people.map((p) => p.who));
}

/** One MP4 of 1280x720 and one WebM of 640x360, the mark only in a tile. */
function files(name: string, mark: (i: number) => boolean, sound: Float32Array): { objects: string } {
  const objects = join(root, name, 'bucket');
  mkdirSync(join(objects, 'finished'), { recursive: true });
  const scratch = join(root, name, 'sound.f32');
  const tile: Patch = { x: 1101, y: 611, width: 160, height: 90 };
  composed(join(objects, 'finished/a.mp4'), 1280, 720, pictures(1280, 720, SECONDS * FPS, tile, mark), sound, scratch);
  composed(join(objects, 'finished/b.webm'), 640, 360, pictures(640, 360, SECONDS * FPS, { x: 471, y: 301, width: 80, height: 45 }, mark), sound, scratch);
  return { objects };
}

/** Scans that run next to each other; each one uses a single thread. */
const SLOTS = 3;
const slots = Array.from({ length: SLOTS }, () => Promise.resolve());
const cases: Promise<void>[] = [];
let failed = 0;

/** Starts the scan as soon as a slot is free. */
function expect(label: string, from: { objects: string; forbid?: string } & Partial<Stored>, exit: number, verdict: string, range?: string, ...more: string[]): void {
  const args = ['--objects', from.objects, '--forbid', from.forbid ?? (range ? nobody : forbid), '--out', join(root, 'out', label.replaceAll(' ', '-')), ...more];
  if (from.keys) args.push('--keys', from.keys);
  if (from.allowed) args.push('--allowed', from.allowed);
  if (range) args.push('--expect-found', range);
  const scan = (): Promise<void> => new Promise((resolve) => {
    execFile(process.execPath, [SCAN, ...args], { encoding: 'utf8', timeout: 120_000, maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
      const code = error ? error.code : 0;
      const last = stdout.trimEnd().split('\n').pop();
      const good = code === exit && last === verdict;
      if (!good) failed++;
      console.log(`${good ? 'pass' : 'FAIL'}  ${label}: exit ${code} ${last}, load ${loadavg()[0]!.toFixed(2)}`);
      if (!good) console.log(stdout.slice(-3000) + stderr.slice(-2000));
      resolve();
    });
  });
  const slot = cases.length % SLOTS;
  slots[slot] = slots[slot]!.then(scan);
  cases.push(slots[slot]!);
}

const began = Date.now();
try {
  const choir = voices(SECONDS, [1, 2, 3]);
  /** The quietest mix: 30 dB below the other voices, while it is on. */
  const quiet = pulses(SECONDS, rms(choir) * 10 ** (-30 / 20) * Math.SQRT2);
  const logRange = `${US}..${US + SECONDS * 1_000_000}`;
  const only = (p: Omit<Media, 'who' | 'id'>): Media[] => [...others, { id: MARKED, who: marked, ...p }];

  const cleanLogs = await bucket('clean-logs', others);
  expect('clean logs', cleanLogs, 0, 'CLEAN');
  expect('clean logs where the mark is demanded', cleanLogs, 1, 'CLEAN', logRange);
  const untimed = { ...cleanLogs, allowed: undefined };
  expect('clean logs without allowed times', untimed, 2, 'NOT PROVEN');
  expect('clean logs, times not judged', untimed, 0, 'CLEAN', undefined, '--times-not-judged');
  const cleanFiles = files('clean-files', never, choir);
  expect('clean finished files', cleanFiles, 0, 'CLEAN');

  const steady = await bucket('steady-logs', only({ pictures: camera(() => true), packets: opus(pulses(SECONDS, 0.5)) }));
  expect('steady mark in logs', steady, 1, 'FOUND');
  expect('steady mark in every window of the logs', steady, 0, 'FOUND', logRange);
  expect('steady mark demanded, with a forbidden name', { ...steady, forbid }, 2, 'NOT PROVEN', logRange);
  const steadyFiles = files('steady-files', () => true, mix(choir, quiet));
  expect('smallest tile and quietest mix in finished files', steadyFiles, 0, 'FOUND', `0s..${SECONDS}s`);

  /** One made file alone in a folder; the helpers leave their steps next to it, outside. */
  const lone = (name: string, make: (path: string) => void): { objects: string } => {
    const objects = join(root, name, 'bucket');
    const work = join(root, name, 'work');
    mkdirSync(objects, { recursive: true });
    mkdirSync(work, { recursive: true });
    const file = name.endsWith('mp4') ? 'a.mp4' : 'a.webm';
    make(join(work, file));
    renameSync(join(work, file), join(objects, file));
    return { objects };
  };
  expect('pictures before the first keyframe', lone('leading-mp4', (p) => leadingPictures(p, voices(3, [1]))), 1, 'FOUND');
  expect('a picture flagged not to be shown', lone('hidden-webm', hiddenPicture), 2, 'NOT PROVEN');
  expect('a tone the head says to skip', lone('skipped-webm', skippedTone), 1, 'FOUND');
  const double = lone('double-mp4', (p) => {
    const clean = readFileSync(join(cleanFiles.objects, 'finished/a.mp4'));
    writeFileSync(p, Buffer.concat([clean, readFileSync(join(steadyFiles.objects, 'finished/a.mp4'))]));
  });
  expect('a second file behind the first', double, 2, 'NOT PROVEN');

  expect('zero space behind the index', lone('space-mp4', (p) => zeroSpace(p, join(cleanFiles.objects, 'finished/a.mp4'))), 0, 'CLEAN');

  const logs = looseLogs();
  expect('a mark on a keyframe without a row', await store('loose-marked', logs.marked), 1, 'FOUND');
  expect('a new track over two objects without a row', await store('loose-clean', logs.clean), 0, 'CLEAN');
  expect('a keyframe one byte short', await store('cut-key', logs.cut), 2, 'NOT PROVEN');
  expect('a picture stored behind the next one', await store('swapped', logs.swapped), 2, 'NOT PROVEN');
  const lossy = await store('lossy', logs.lossy);
  expect('pictures behind a loss', lossy, 2, 'NOT PROVEN');
  expect('pictures behind a loss, allowed', lossy, 0, 'CLEAN', undefined, '--allow-loss');

  const one = (i: number): boolean => i === 33;
  const short = await bucket('short-logs', only({ pictures: camera(one), packets: opus(burst(SECONDS, 3.3)) }));
  expect('one picture and one burst in logs', short, 1, 'FOUND');
  expect('one picture and one burst in logs, demanded', short, 0, 'FOUND', `${US}..${US + 5_000_000}`);
  expect('one short mark does not fill a longer range', short, 2, 'NOT PROVEN', logRange);
  const shortFiles = files('short-files', one, mix(choir, burst(SECONDS, 3.3)));
  expect('one picture and one burst in finished files', shortFiles, 0, 'FOUND', '0s..5s');
  await Promise.all(cases);
  const report = readFileSync(join(root, 'out', 'one-picture-and-one-burst-in-finished-files', 'report.txt'), 'utf8');
  const single = ['a.mp4', 'b.webm'].every((f) => report.split('\n').filter((l) => l.startsWith('  magenta') && l.includes(f)).length === 1);
  if (!single) failed++;
  console.log(`${single ? 'pass' : 'FAIL'}  exactly one picture per finished file holds the mark`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`selftest: ${failed === 0 ? 'PASS' : `FAIL (${failed})`} in ${((Date.now() - began) / 1000).toFixed(0)} s`);
process.exitCode = failed === 0 ? 0 : 1;
