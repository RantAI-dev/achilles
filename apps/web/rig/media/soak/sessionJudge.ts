/** Pure judge for the row that asks whether one person stayed in one session from the first look to the leaving. */
import { HOUR_TOKEN_SECONDS } from './calmToken.ts';
import { CLOCK_SLACK_MS, LEAVING_MS } from './clock.ts';
import { buildPlan } from './plan.ts';
import { reloadSpans } from './reloads.ts';
import type { SessionLine, SessionView } from './sessions.ts';
import { SESSION_MS } from './signalLoss.ts';
import type { Act, JudgeRow, SoakConfig } from './types.ts';

export const SESSION_ROW = 'One session, all the time';
const MINUTE = 60_000;
const HOLE_MS = 5 * MINUTE;

const fmtTime = (t: number, t0: number): string => `+${Math.round((t - t0) / 1000)} s`;
const fmtLength = (ms: number): string => `${Math.floor(ms / (60 * MINUTE))} h ${Math.floor(ms / MINUTE) % 60} min`;
const tracksOf = (view: SessionView): string => view.tracks.map((t) => `${t.source}:${t.sid}`).sort().join(' ');
const viewIn = (line: SessionLine): SessionView | null | undefined =>
  line.k === 'self' ? line.me : line.k === 'seen' ? line.seen : undefined;

export function judgeSession(config: SoakConfig, acts: readonly Act[], lines: readonly SessionLine[], lastT: number): JudgeRow {
  const name = SESSION_ROW;
  const t0 = config.startedAt;
  const stays = config.calmPeople.at(-1)!;
  const leave = acts.find((a) => a.kind === 'calm-leave');
  const leaveAt = leave?.t ?? lastT;
  const saidUntil = leave ? leave.t - LEAVING_MS : lastT;
  const inRun = lines
    // The others look at themselves too, for the judge of the connections. This row asks about one person.
    .filter((l) => (l.k !== 'self' || l.who === stays) && l.t >= t0 && l.t < (l.k === 'said' ? saidUntil : leaveAt))
    .sort((a, b) => a.t - b.t);
  const spans = reloadSpans(acts, leaveAt);
  const within = (t: number, who: string, comesBack: boolean) =>
    spans.filter((s) => s.who === who && s.comesBack === comesBack && t >= s.start - CLOCK_SLACK_MS && t <= s.end + CLOCK_SLACK_MS);

  // What a person who stays looks like: by its own word, or else by the first who saw it.
  const earliest = inRun.find((l) => l.k === 'self' && l.me) ?? inRun.find((l) => viewIn(l));
  const first = earliest && viewIn(earliest);
  const faultOf = (line: SessionLine): string | null => {
    if (line.k === 'said') {
      if (line.who === stays) {
        if (line.name === 'disconnected' || line.name === 'reconnecting') return `${stays} said ${line.name}`;
        if (line.name === 'signalReconnecting' && within(line.t, stays, true).length === 0) {
          return `${stays} lost the signalling unasked`;
        }
        return null;
      }
      // The last to join at the start is news to the others, who may stamp it after the run began.
      if (line.name === 'participantConnected' && line.t <= t0 + CLOCK_SLACK_MS) return null;
      // Who loads the page again meets everybody anew.
      if (line.name === 'participantConnected' && within(line.t, line.who, false).length > 0) return null;
      return `${line.who} was told ${line.name} of ${stays}`;
    }
    if (line.k === 'seen' && line.seen === null) return `${line.who} did not see ${stays}`;
    const view = viewIn(line);
    if (!view || !first) return null;
    if (view.sid !== first.sid) return `${line.who} saw another session of ${stays}`;
    return tracksOf(view) === tracksOf(first) ? null : `${line.who} saw other tracks of ${stays}`;
  };
  for (const line of inRun) {
    const fault = faultOf(line);
    if (fault) return { name, outcome: 'fails', firstFailureAt: line.t, detail: `at ${fmtTime(line.t, t0)}: ${fault}` };
  }

  const notShown = (why: string): JudgeRow => ({ name, outcome: 'can-not-tell', detail: `not shown: ${why}` });
  if (!inRun.some((l) => l.k === 'self' && l.me)) return notShown('no session ids were recorded');
  for (const k of ['self', 'seen'] as const) {
    const looks = [t0, ...inRun.filter((l) => l.k === k && viewIn(l)).map((l) => l.t), leaveAt];
    const hole = looks.findIndex((t, i) => i > 0 && t - looks[i - 1]! > HOLE_MS);
    if (hole > 0) {
      const whose = k === 'self' ? `by ${stays}` : 'by another';
      return notShown(`no look ${whose} for ${Math.round((looks[hole]! - looks[hole - 1]!) / MINUTE)} min from ${fmtTime(looks[hole - 1]!, t0)}`);
    }
  }
  const said = (what: string, from: number, until: number) =>
    inRun.find((l) => l.k === 'said' && l.who === stays && l.name === what && l.t >= from && l.t <= until);
  const planned = buildPlan(config).reloads.some((r) => r.comesBack);
  let lossMs: number | null = null;
  /** How old the first token was when the signalling was lost. */
  let tokenAgeMs = 0;
  for (const span of spans.filter((s) => s.who === stays && s.comesBack)) {
    const lost = said('signalReconnecting', span.start - CLOCK_SLACK_MS, span.end + CLOCK_SLACK_MS);
    const back = lost && said('reconnected', lost.t, span.end + CLOCK_SLACK_MS);
    if (!lost || !back) continue;
    lossMs = back.t - lost.t;
    tokenAgeMs = span.start - t0;
  }
  if (planned && lossMs === null) return notShown('the planned loss of signalling was not seen');
  const tokenMs = (config.calmTokenSeconds ?? HOUR_TOKEN_SECONDS) * 1000;
  if (lossMs !== null && tokenAgeMs <= tokenMs) return notShown('the first token was still good');
  const error = acts.find((a) => a.kind === 'calm-error' && a.who === stays);
  if (error) return notShown(`calm-error of ${stays} at ${fmtTime(error.t, t0)}`);
  const length = inRun.filter((l) => l.k === 'self' && l.me).at(-1)!.t - t0;
  if (!config.rehearsal && length < SESSION_MS) return notShown(`only ${fmtLength(length)} in one session`);
  const loss = lossMs === null
    ? 'no loss of signalling planned'
    : `signalling lost and back after ${(lossMs / 1000).toFixed(1)} s, ` +
      `token of ${Math.round(tokenMs / MINUTE)} min, ${Math.floor(tokenAgeMs / MINUTE)} min old`;
  return { name, outcome: 'holds', detail: `one session for ${fmtLength(length)}, ${loss}` };
}
