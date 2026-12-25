/** Checks a saved `blocks.json` against its metadata and schedule, and encodes non-finite numbers safely. */
import { parseSteps } from '../run/steps.ts';
import { WINDOWS } from './joinNumbers.ts';
import { SHARER, THIRD } from './stage.ts';
import { blockSchedule, type BlockRecord, type VersusMeta } from './verdict.ts';

/** True for NaN, Infinity, -Infinity, or their JSON form `"broken"`. `null` means "never" and is not broken. */
export const isBroken = (value: unknown): boolean =>
  value === 'broken' || (typeof value === 'number' && !Number.isFinite(value));

/** Writes non-finite numbers in `blocks.json` as `"broken"` so `--report` matches the live run. */
export const blocksReplacer = (_key: string, value: unknown): unknown =>
  typeof value === 'number' && !Number.isFinite(value) ? 'broken' : value;

/** Writes `Infinity` as `"never"`, `-Infinity` as `"-never"`, and `NaN` as `"broken"` in `values.json`. */
export function valuesReplacer(_key: string, value: unknown): unknown {
  if (typeof value !== 'number' || Number.isFinite(value)) return value;
  if (Number.isNaN(value)) return 'broken';
  return value > 0 ? 'never' : '-never';
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isPositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1;
const isNonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

function checkMeta(raw: unknown): VersusMeta {
  if (!isRecord(raw)) throw new Error('meta must be an object');
  if (raw.what !== 'join' && raw.what !== 'share') throw new Error(`meta.what is invalid: ${String(raw.what)}`);
  if (!isNonEmpty(raw.shape)) throw new Error('meta.shape is missing');
  parseSteps(`${raw.shape}:1`);
  if (raw.browser !== 'chrome' && raw.browser !== 'firefox') throw new Error(`meta.browser is invalid: ${String(raw.browser)}`);
  if (!isPositiveInt(raw.blocks)) throw new Error(`meta.blocks is invalid: ${String(raw.blocks)}`);
  if (!isPositiveInt(raw.startsPerBlock)) throw new Error(`meta.startsPerBlock is invalid: ${String(raw.startsPerBlock)}`);
  if (!isRecord(raw.servers) || !isNonEmpty(raw.servers.reference) || !isNonEmpty(raw.servers.candidate)) {
    throw new Error('meta.servers must name reference and candidate');
  }
  if (!['running', 'finished', 'interrupted', 'failed'].includes(String(raw.state))) {
    throw new Error(`meta.state is invalid: ${String(raw.state)}`);
  }
  if (raw.stopReason !== null && typeof raw.stopReason !== 'string') {
    throw new Error('meta.stopReason must be a string or null');
  }
  return raw as unknown as VersusMeta;
}

function checkStart(raw: unknown, index: number, blockLabel: string, slotKey: string, what: VersusMeta['what']) {
  const startNo = isRecord(raw) && raw.no !== undefined ? String(raw.no) : String(index);
  const where = `${blockLabel} (${slotKey}) start ${startNo}`;
  if (!isRecord(raw)) throw new Error(`${where}: must be an object`);
  if (what === 'share') {
    if (!isRecord(raw.share)) throw new Error(`${where}: missing share`);
    return;
  }
  if (!isRecord(raw.join)) throw new Error(`${where}: missing join`);
  if (!Array.isArray(raw.join.heard) || raw.join.heard.length !== 2) {
    throw new Error(`${where}: join.heard must hold both senders`);
  }
  const senders = new Set<string>();
  raw.join.heard.forEach((entry, h) => {
    if (!isRecord(entry) || !isNonEmpty(entry.from)) throw new Error(`${where}: join.heard[${h}] must name a sender`);
    senders.add(entry.from);
    if (!Array.isArray(entry.windows) || entry.windows.length !== WINDOWS.length) {
      throw new Error(`${where}: join.heard[${h}].windows must hold ${WINDOWS.length} windows`);
    }
  });
  if (!senders.has(SHARER) || !senders.has(THIRD)) {
    throw new Error(`${where}: join.heard must hold both ${SHARER} and ${THIRD}`);
  }
}

function checkBlock(
  raw: unknown,
  index: number,
  meta: VersusMeta,
  allowedSlots: ReadonlySet<string>,
  seenAttempts: Set<string>,
  startedSlots: Set<string>,
) {
  const label = `block[${index}]`;
  if (!isRecord(raw)) throw new Error(`${label} must be an object`);
  if (raw.role !== 'reference' && raw.role !== 'candidate') throw new Error(`${label}: invalid role ${String(raw.role)}`);
  if (!isPositiveInt(raw.no)) throw new Error(`${label}: invalid block number ${String(raw.no)}`);
  if (raw.attempt !== 1 && raw.attempt !== 2) throw new Error(`${label}: invalid attempt ${String(raw.attempt)}`);
  if (typeof raw.serverStarted !== 'boolean') throw new Error(`${label}: serverStarted must be a boolean`);
  const slotKey = `${raw.role}:${raw.no}`;
  if (!allowedSlots.has(slotKey)) throw new Error(`${label}: slot ${slotKey} is not in schedule for ${meta.blocks} blocks`);
  const attemptKey = `${slotKey}:${raw.attempt}`;
  if (seenAttempts.has(attemptKey)) throw new Error(`${label}: duplicate slot attempt ${attemptKey}`);
  seenAttempts.add(attemptKey);
  if (raw.serverStarted) {
    if (startedSlots.has(slotKey)) throw new Error(`${label}: slot ${slotKey} already has a started attempt`);
    startedSlots.add(slotKey);
  }

  const session = raw.session;
  if (!isRecord(session)) throw new Error(`${label}: session must be an object`);
  if (session.what !== meta.what) throw new Error(`${label} (${slotKey}): what ${String(session.what)} != ${meta.what}`);
  if (session.shape !== meta.shape) throw new Error(`${label} (${slotKey}): shape ${String(session.shape)} != ${meta.shape}`);
  if (session.browser !== meta.browser) throw new Error(`${label} (${slotKey}): browser ${String(session.browser)} != ${meta.browser}`);
  const expectedRecipe = meta.servers[raw.role];
  if (session.recipe !== expectedRecipe) throw new Error(`${label} (${slotKey}): recipe ${String(session.recipe)} != ${expectedRecipe}`);
  if (session.wanted !== meta.startsPerBlock) {
    throw new Error(`${label} (${slotKey}): wanted ${String(session.wanted)} != ${meta.startsPerBlock}`);
  }
  if (!Array.isArray(session.starts)) throw new Error(`${label} (${slotKey}): starts must be an array`);
  if (session.starts.length > meta.startsPerBlock) {
    throw new Error(`${label} (${slotKey}): ${session.starts.length} starts exceeds plan ${meta.startsPerBlock}`);
  }
  if (!raw.serverStarted && session.starts.length > 0) {
    throw new Error(`${label} (${slotKey}): server did not start but holds ${session.starts.length} starts`);
  }
  session.starts.forEach((start, s) => checkStart(start, s, label, slotKey, meta.what));
}

/** Validates a loaded `blocks.json` before anything is judged. Throws naming the bad field or block. */
export function validateSession(raw: unknown): { meta: VersusMeta; blocks: BlockRecord[] } {
  if (!isRecord(raw)) throw new Error('blocks.json must be an object');
  const meta = checkMeta(raw.meta);
  if (!Array.isArray(raw.blocks)) throw new Error('blocks must be an array');
  const allowedSlots = new Set(blockSchedule(meta.blocks).map((s) => `${s.role}:${s.no}`));
  const seenAttempts = new Set<string>();
  const startedSlots = new Set<string>();
  raw.blocks.forEach((block, i) => checkBlock(block, i, meta, allowedSlots, seenAttempts, startedSlots));
  return { meta, blocks: raw.blocks as BlockRecord[] };
}
