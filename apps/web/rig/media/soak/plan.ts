/** Pure timeline builder for soak runs: rests, overload cycles, calm reloads, office cuts, and churn. */
import { BROWSER_MEMORY } from './browserMemory.ts';
import { HOUR_TOKEN_SECONDS, REHEARSAL_TOKEN_SECONDS } from './calmToken.ts';
import { createRng } from './rng.ts';
import { noPlace, placeApart } from './signalLoss.ts';
import type { Act, ExitMode, OverloadWindowState, PlannedChurn, PlannedOffice, PlannedReload, SoakConfig, SoakPlan, Span } from './types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SECOND = 1000;

export const CALM_PEOPLE = ['ana', 'ben', 'cleo'];

/** A microphone has sent more than 65,536 packets by then, so a page that loads now joins old tracks. */
export const LATE_PAGE_MS = 23 * MINUTE;
const LATE_PAGE_REHEARSAL_MS = 28 * MINUTE;
/** The reload's own minute is the first of them. */
const AFTER_LATE_PAGE_MS = 3 * MINUTE;
/** A join token of a rehearsal is over by then. */
const LATE_PAGE_LOSS_MS = 11 * MINUTE;

export function resolveCores(given: string | undefined, cpuCount: number): string {
  if (given !== undefined && given !== '') return given;
  if (cpuCount >= 4) return '0-3';
  throw new Error(`machine has only ${cpuCount} CPU(s); pass --cores explicitly`);
}

/** Builds default timing parameters for an 8-hour run or a shorter rehearsal. */
export function buildConfig(given: {
  recipeName: string;
  serverMemory: string;
  hours: number;
  minutes?: number;
  seed: number;
  startedAt: number;
  keepFreeGb?: number;
  cores?: string;
  browser?: 'chrome' | 'firefox';
}): SoakConfig {
  const durationMs = given.minutes !== undefined ? given.minutes * MINUTE : given.hours * HOUR;
  const rehearsal = given.minutes !== undefined || durationMs < 2 * HOUR;
  const latePage = rehearsal && durationMs >= LATE_PAGE_REHEARSAL_MS;
  return {
    recipeName: given.recipeName,
    serverMemory: given.serverMemory,
    durationMs,
    rehearsal,
    seed: given.seed,
    startedAt: given.startedAt,
    restEveryMs: rehearsal ? 5 * MINUTE : 30 * MINUTE,
    restSettleMs: 90 * SECOND,
    overloadOnMs: rehearsal ? 2 * MINUTE : 10 * MINUTE,
    // The longer steps leave the minutes after the late page without overload.
    overloadOffMs: latePage ? 3 * MINUTE : rehearsal ? 2 * MINUTE : 10 * MINUTE,
    officeEveryMs: latePage ? 9 * MINUTE : rehearsal ? 7 * MINUTE : HOUR,
    officeSize: 15,
    officeReturnWaitMs: 12 * SECOND,
    reloadEveryMs: rehearsal ? 6 * MINUTE : HOUR,
    reloadWindowMs: MINUTE,
    drainMs: rehearsal ? 2 * MINUTE : 10 * MINUTE,
    keepFreeGb: given.keepFreeGb ?? 12,
    browserMemory: BROWSER_MEMORY,
    calmTokenSeconds: rehearsal ? REHEARSAL_TOKEN_SECONDS : HOUR_TOKEN_SECONDS,
    ...(latePage ? { latePage } : {}),
    ...(given.cores !== undefined ? { cores: given.cores } : {}),
    sampleEveryMs: 10 * SECOND,
    calmPeople: [...CALM_PEOPLE],
    browser: given.browser ?? 'chrome',
  };
}

function overlapsAny(span: Span, blocks: readonly Span[], padMs = 0): boolean {
  return blocks.some((b) => span.start < b.end + padMs && span.end > b.start - padMs);
}

/** Splits a span so none of its pieces overlap any blocked window. */
function subtractBlocks(span: Span, blocks: readonly Span[]): Span[] {
  let pieces: Span[] = [span];
  for (const block of blocks) {
    pieces = pieces.flatMap((p) => {
      if (p.end <= block.start || p.start >= block.end) return [p];
      const out: Span[] = [];
      if (p.start < block.start) out.push({ start: p.start, end: block.start });
      if (p.end > block.end) out.push({ start: block.end, end: p.end });
      return out;
    });
  }
  return pieces;
}

function planRests(config: SoakConfig): Span[] {
  const rests: Span[] = [];
  for (let at = config.restEveryMs; at + config.restSettleMs <= config.durationMs; at += config.restEveryMs) {
    rests.push({ start: at, end: at + config.restSettleMs });
  }
  return rests;
}

function planOverloads(config: SoakConfig, rests: readonly Span[]): Span[] {
  const raw: Span[] = [];
  const step = config.overloadOnMs + config.overloadOffMs;
  for (let start = 0; start < config.durationMs; start += step) {
    raw.push({ start, end: Math.min(config.durationMs, start + config.overloadOnMs) });
  }
  return raw.flatMap((s) => subtractBlocks(s, rests)).filter((s) => s.end - s.start >= 30 * SECOND);
}

function planReloads(
  config: SoakConfig,
  rests: readonly Span[],
  overloads: readonly Span[],
  offices: readonly PlannedOffice[],
): PlannedReload[] {
  // One person never joins again. A join token lasts one hour, so losing the signalling after six hours shows
  // that the server gave a fresh token in time and still knows the session.
  const stays = config.calmPeople.at(-1)!;
  const others = config.calmPeople.slice(0, -1);
  const reloads: PlannedReload[] = [];
  let index = 0;
  for (let at = config.reloadEveryMs; at + config.reloadWindowMs <= config.durationMs; at += config.reloadEveryMs) {
    let startMs = at;
    // Shift past a rest window if a reload would interrupt a quiet reading.
    for (const rest of rests) {
      if (startMs < rest.end && startMs + config.reloadWindowMs > rest.start) {
        startMs = rest.end + 5 * SECOND;
      }
    }
    if (startMs + config.reloadWindowMs > config.durationMs) break;
    const who = others[index % others.length]!;
    reloads.push({ who, startMs, endMs: startMs + config.reloadWindowMs });
    index++;
  }
  const placed = (who: string, from: number, until?: number) => {
    const { startMs, distanceMs } = placeApart(config, from, rests, overloads, offices, until);
    return { who, startMs, endMs: startMs + config.reloadWindowMs, distanceMs };
  };
  if (config.latePage) {
    // One early page only: every further reload takes a minute from the calm room.
    const late = placed(others[0]!, LATE_PAGE_MS, config.durationMs - AFTER_LATE_PAGE_MS);
    const loss = placed(stays, LATE_PAGE_LOSS_MS, late.startMs - config.reloadWindowMs);
    return [reloads[0]!, { ...loss, comesBack: true }, late];
  }
  // With one reload only, everybody would keep the first session and no reload would be tried.
  if (reloads.length > 1) {
    reloads.push({ ...placed(stays, reloads.pop()!.startMs), comesBack: true });
  } else if (!config.rehearsal) {
    throw noPlace(config);
  }
  return reloads;
}

function planOffices(config: SoakConfig, rests: readonly Span[]): PlannedOffice[] {
  const offices: PlannedOffice[] = [];
  const joinLeadMs = 15 * SECOND;
  const tailMs = 95 * SECOND;
  let hour = 1;
  for (let cutBase = config.officeEveryMs; cutBase + tailMs <= config.durationMs; cutBase += config.officeEveryMs) {
    let cutMs = cutBase;
    for (const rest of rests) {
      if (cutMs - joinLeadMs < rest.end && cutMs + tailMs > rest.start) {
        cutMs = rest.end + joinLeadMs + 5 * SECOND;
      }
    }
    const returns = hour % 2 === 1;
    const returnAfterMs = config.officeReturnWaitMs;
    const endMs = cutMs + (returns ? returnAfterMs + 45 * SECOND : 95 * SECOND);
    if (endMs <= config.durationMs && !overlapsAny({ start: cutMs - joinLeadMs, end: endMs }, rests)) {
      offices.push({
        hour,
        room: `office-${hour}`,
        joinMs: cutMs - joinLeadMs,
        cutMs,
        returns,
        returnAfterMs,
        endMs,
        size: config.officeSize,
      });
    }
    hour++;
  }
  return offices;
}

function planChurn(config: SoakConfig, rests: readonly Span[], seed: number): PlannedChurn[] {
  const rng = createRng(seed);
  const churns: PlannedChurn[] = [];
  const lanes = 3;
  // Stagger lanes so 2 to 3 churn rooms overlap most of the active time.
  const nextAt = [5 * SECOND, 18 * SECOND, 32 * SECOND];
  let seq = 1;
  const MODES: readonly ExitMode[] = ['leave', 'kill', 'cut'];
  const minStayMs = 20 * SECOND;
  const maxStayMs = 90 * SECOND;

  while (true) {
    let lane = 0;
    for (let i = 1; i < lanes; i++) {
      if (nextAt[i]! < nextAt[lane]!) lane = i;
    }
    let startMs = nextAt[lane]!;
    if (startMs + minStayMs >= config.durationMs) break;

    const restHit = rests.find((r) => startMs < r.end && startMs + minStayMs > r.start - 5 * SECOND);
    if (restHit) {
      nextAt[lane] = restHit.end + rng.int(2, 10) * SECOND;
      continue;
    }

    const nextRest = rests.find((r) => r.start > startMs);
    const hardLimit = Math.min(config.durationMs, nextRest ? nextRest.start - 5 * SECOND : config.durationMs);
    const maxReturnTail = 40 * SECOND;
    const stayMs = Math.min(rng.int(minStayMs, maxStayMs), hardLimit - startMs - maxReturnTail);
    if (stayMs < minStayMs) {
      nextAt[lane] = nextRest ? nextRest.end + rng.int(2, 10) * SECOND : config.durationMs;
      continue;
    }

    // Occasionally keep only 2 active rooms instead of 3.
    if (lane === 2 && rng.chance(0.35)) {
      nextAt[lane] = startMs + rng.int(15, 40) * SECOND;
      continue;
    }

    const mode = rng.pick(MODES);
    const returns = mode === 'cut' && rng.chance(0.5);
    const returnAfterMs = returns ? rng.int(5, 20) * SECOND : 0;
    const endMs = startMs + stayMs;
    const group = `churn-${seq}`;
    churns.push({
      group,
      room: group,
      startMs,
      endMs,
      mode,
      returns,
      returnAfterMs,
      videoPubs: 1,
      audioPubs: 1,
      subs: 1,
    });
    seq++;
    nextAt[lane] = endMs + (returns ? returnAfterMs + 15 * SECOND : rng.int(5, 15) * SECOND);
  }

  return churns.sort((a, b) => a.startMs - b.startMs);
}

/** Builds the rest windows for the active part of a soak run without invoking reload placement. */
export function plannedRests(config: SoakConfig): Span[] {
  return planRests({ ...config, durationMs: Math.max(0, config.durationMs - config.drainMs) });
}

/** Builds the complete deterministic soak plan from config and seed, leaving `drainMs` empty at the end. */
export function buildPlan(config: SoakConfig): SoakPlan {
  const activeMs = Math.max(0, config.durationMs - config.drainMs);
  const activeConfig: SoakConfig = { ...config, durationMs: activeMs };
  const rests = planRests(activeConfig);
  const overloads = planOverloads(activeConfig, rests);
  const offices = planOffices(activeConfig, rests);
  const reloads = planReloads(activeConfig, rests, overloads, offices);
  const churns = planChurn(activeConfig, rests, config.seed);
  return { rests, overloads, reloads, offices, churns };
}

/**
 * The plan of a finished run. A folder can be from a program that placed the reload of the person who stays
 * elsewhere, so its own act says where it was.
 * With a second reload of this person only the last is taken. This concerns old folders only.
 */
export function planAsRun(config: SoakConfig, acts: readonly Act[]): SoakPlan {
  const plan = buildPlan(config);
  const stays = config.calmPeople.at(-1);
  const began = acts.filter((a) => a.kind === 'calm-reload-start' && a.who === stays).at(-1);
  if (!began) return plan;
  const startMs = began.t - config.startedAt;
  const moved = (r: PlannedReload) => (r.who === stays ? { ...r, startMs, endMs: startMs + config.reloadWindowMs } : r);
  return { ...plan, reloads: plan.reloads.map(moved) };
}

export interface PlannedMinuteContext {
  overloadState: OverloadWindowState;
  resting: boolean;
  reloading: boolean;
}

/** Shared by the runner and the judge so both classify every minute identically. */
export function minuteContext(plan: SoakPlan, relStart: number, relEnd: number): PlannedMinuteContext {
  const overlap = (s: Span) => Math.min(relEnd, s.end) - Math.max(relStart, s.start);
  const onMs = plan.overloads.reduce((sum, s) => sum + Math.max(0, overlap(s)), 0);
  const overloadState: OverloadWindowState = onMs >= relEnd - relStart ? 'on' : onMs <= 0 ? 'off' : 'mixed';
  const resting = plan.rests.some((r) => relStart < r.end && relEnd > r.start);
  const reloading = plan.reloads.some((r) => relStart < r.endMs && relEnd > r.startMs);
  return { overloadState, resting, reloading };
}
