// Manual order ranking (`POST /v1/work-items/{itemId}/rank`) and arbitrary-precision decimal
// comparisons matching PostgreSQL `numeric` (crates/achilles-tasks/src/items/rank.rs).
import {
  collectUnknownFields,
  type FieldError,
  fieldError,
  noContentResponse,
  parseUuid,
} from '../../http';
import type { RequestContext } from '../../handlers/auth';
import type { WorkState } from '../state';
import {
  conflict,
  denied,
  invalidField,
  invalidFields,
  openWork,
  parsePathId,
  requireItemRead,
} from './access';
import { readJsonBody } from './bodies';

interface BigDecimal {
  unscaled: bigint;
  scale: number;
}

const NUMERIC_RE = /^-?\d+(?:\.\d+)?$/;
const RANK_KEYS = new Set(['beforeId', 'afterId']);

export function isValidNumericCursor(raw: string): boolean {
  return NUMERIC_RE.test(raw);
}

function normalize(unscaled: bigint, scale: number): BigDecimal {
  if (unscaled === 0n) return { unscaled: 0n, scale: 0 };
  let u = unscaled;
  let s = scale;
  while (s > 0 && u % 10n === 0n) {
    u /= 10n;
    s -= 1;
  }
  return { unscaled: u, scale: s };
}

function parseDecimal(raw: string): BigDecimal {
  const neg = raw.startsWith('-');
  const body = neg ? raw.slice(1) : raw;
  const dot = body.indexOf('.');
  if (dot === -1) {
    return normalize(BigInt(neg ? `-${body}` : body), 0);
  }
  const intPart = body.slice(0, dot);
  const fracPart = body.slice(dot + 1);
  return normalize(BigInt((neg ? '-' : '') + intPart + fracPart), fracPart.length);
}

function formatDecimal(dec: BigDecimal): string {
  const norm = normalize(dec.unscaled, dec.scale);
  if (norm.unscaled === 0n) return '0';
  if (norm.scale === 0) return norm.unscaled.toString();
  const neg = norm.unscaled < 0n;
  const digits = (neg ? -norm.unscaled : norm.unscaled).toString();
  const padded = digits.length <= norm.scale ? '0'.repeat(norm.scale - digits.length + 1) + digits : digits;
  const split = padded.length - norm.scale;
  return `${neg ? '-' : ''}${padded.slice(0, split)}.${padded.slice(split)}`;
}

function align(a: BigDecimal, b: BigDecimal): [bigint, bigint, number] {
  if (a.scale === b.scale) return [a.unscaled, b.unscaled, a.scale];
  if (a.scale > b.scale) {
    return [a.unscaled, b.unscaled * 10n ** BigInt(a.scale - b.scale), a.scale];
  }
  return [a.unscaled * 10n ** BigInt(b.scale - a.scale), b.unscaled, b.scale];
}

export function compareDecimalStrings(aRaw: string, bRaw: string): number {
  const [au, bu] = align(parseDecimal(aRaw), parseDecimal(bRaw));
  return au < bu ? -1 : au > bu ? 1 : 0;
}

function addDecimal(a: BigDecimal, b: BigDecimal): BigDecimal {
  const [au, bu, scale] = align(a, b);
  return normalize(au + bu, scale);
}

function subDecimal(a: BigDecimal, b: BigDecimal): BigDecimal {
  const [au, bu, scale] = align(a, b);
  return normalize(au - bu, scale);
}

function midpoint(aRaw: string, bRaw: string): string {
  const sum = addDecimal(parseDecimal(aRaw), parseDecimal(bRaw));
  return formatDecimal(normalize(sum.unscaled * 5n, sum.scale + 1));
}

function offsetByOne(raw: string, delta: 1 | -1): string {
  return formatDecimal(addDecimal(parseDecimal(raw), { unscaled: BigInt(delta), scale: 0 }));
}

function decimalPlacesFor(count: number): number {
  let digits = 1;
  let cap = 10;
  while (cap <= count) {
    digits += 1;
    cap *= 10;
  }
  return digits;
}

export function rankOf(state: WorkState, itemId: string): string {
  return state.ranks.get(itemId) ?? '0';
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type Anchor = { kind: 'before'; id: string; field: '/beforeId' } | { kind: 'after'; id: string; field: '/afterId' };

function parseAnchorBody(
  obj: Record<string, unknown>,
  requestId: string,
): { ok: true; anchor: Anchor } | { ok: false; response: Response } {
  const errors: FieldError[] = collectUnknownFields(obj, RANK_KEYS);
  for (const key of ['beforeId', 'afterId'] as const) {
    if (key in obj && obj[key] !== null && typeof obj[key] !== 'string') {
      errors.push(fieldError(`/${key}`, 'invalid_type', `${key} must be a string or null.`));
    }
  }
  if (errors.length > 0) return { ok: false, response: invalidFields(requestId, errors) };

  const beforeRaw = typeof obj.beforeId === 'string' ? obj.beforeId : null;
  const afterRaw = typeof obj.afterId === 'string' ? obj.afterId : null;
  if ((beforeRaw === null) === (afterRaw === null)) {
    return { ok: false, response: invalidField(requestId, '/') };
  }
  if (beforeRaw !== null) {
    const id = parseUuid(beforeRaw);
    if (!id) return { ok: false, response: invalidField(requestId, '/beforeId') };
    return { ok: true, anchor: { kind: 'before', id, field: '/beforeId' } };
  }
  const id = parseUuid(afterRaw!);
  if (!id) return { ok: false, response: invalidField(requestId, '/afterId') };
  return { ok: true, anchor: { kind: 'after', id, field: '/afterId' } };
}

function redistributeEqualRun(
  state: WorkState,
  itemId: string,
  anchor: Anchor,
  anchorRank: string,
): void {
  const tied: string[] = [];
  let lo: string | null = null;
  let hi: string | null = null;

  for (const candidateId of state.items.keys()) {
    if (candidateId === itemId) continue;
    const candidateRank = rankOf(state, candidateId);
    const cmp = compareDecimalStrings(candidateRank, anchorRank);
    if (cmp === 0) {
      tied.push(candidateId);
    } else if (cmp < 0) {
      if (lo === null || compareDecimalStrings(candidateRank, lo) > 0) lo = candidateRank;
    } else if (hi === null || compareDecimalStrings(candidateRank, hi) < 0) {
      hi = candidateRank;
    }
  }

  tied.sort(compareText);
  const pos = tied.indexOf(anchor.id);
  if (pos === -1) return;
  tied.splice(anchor.kind === 'before' ? pos : pos + 1, 0, itemId);

  const loDec = parseDecimal(lo ?? offsetByOne(anchorRank, -1));
  const hiDec = parseDecimal(hi ?? offsetByOne(anchorRank, 1));
  const span = subDecimal(hiDec, loDec);
  const digits = decimalPlacesFor(tied.length);

  for (let idx = 0; idx < tied.length; idx += 1) {
    const ordinal = BigInt(idx + 1);
    const delta = normalize(span.unscaled * ordinal, span.scale + digits);
    state.ranks.set(tied[idx]!, formatDecimal(addDecimal(loDec, delta)));
  }
}

export async function handleRankWorkItem(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseAnchorBody(body.body, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  const anchor = parsed.anchor;

  // Order of checks matches rank.rs: item readable (404), caller may edit (403),
  // anchor != item (400), anchor readable (404), item not archived / project active (409).
  const itemRes = requireItemRead(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const item = itemRes.item;
  if (work.caller.role === 'guest' && item.assigneeId !== work.caller.userId) {
    return denied(ctx.requestId);
  }
  if (anchor.id === itemId.id) {
    return invalidField(ctx.requestId, anchor.field);
  }
  const anchorRes = requireItemRead(work, anchor.id);
  if (!anchorRes.ok) return anchorRes.response;
  const projectState = item.projectId
    ? (work.state.projects.get(item.projectId)?.state ?? 'active')
    : 'active';
  if (item.isArchived || projectState !== 'active') {
    return conflict(ctx.requestId);
  }

  const anchorRank = rankOf(work.state, anchor.id);
  let neighbour: { id: string; rank: string } | null = null;
  for (const candidateId of work.state.items.keys()) {
    if (candidateId === itemId.id) continue;
    const candidateRank = rankOf(work.state, candidateId);
    const cmp = compareDecimalStrings(candidateRank, anchorRank);
    if (anchor.kind === 'before') {
      if (cmp > 0 || (cmp === 0 && compareText(candidateId, anchor.id) >= 0)) continue;
      if (
        neighbour === null ||
        compareDecimalStrings(candidateRank, neighbour.rank) > 0 ||
        (compareDecimalStrings(candidateRank, neighbour.rank) === 0 && compareText(candidateId, neighbour.id) > 0)
      ) {
        neighbour = { id: candidateId, rank: candidateRank };
      }
    } else {
      if (cmp < 0 || (cmp === 0 && compareText(candidateId, anchor.id) <= 0)) continue;
      if (
        neighbour === null ||
        compareDecimalStrings(candidateRank, neighbour.rank) < 0 ||
        (compareDecimalStrings(candidateRank, neighbour.rank) === 0 && compareText(candidateId, neighbour.id) < 0)
      ) {
        neighbour = { id: candidateId, rank: candidateRank };
      }
    }
  }

  if (neighbour === null) {
    work.state.ranks.set(itemId.id, offsetByOne(anchorRank, anchor.kind === 'before' ? -1 : 1));
  } else if (compareDecimalStrings(neighbour.rank, anchorRank) !== 0) {
    work.state.ranks.set(itemId.id, midpoint(anchorRank, neighbour.rank));
  } else {
    redistributeEqualRun(work.state, itemId.id, anchor, anchorRank);
  }

  ctx.store.audit(
    work.caller.orgId,
    'work.item_ranked',
    'work_item',
    itemId.id,
    anchor.kind === 'before' ? { beforeId: anchor.id } : { afterId: anchor.id },
  );
  return noContentResponse(ctx.requestId);
}
