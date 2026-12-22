/**
 * Pure summary & metric computation for the connection-mark measurement driver.
 * Kept separate from the CDP driver so every metric can be verified in isolation
 * and the driver stays well under the file-size limit.
 */

export interface Sample {
  ts: number; // wall-clock ms epoch, taken by the driver
  hostTile: string;
  hostList: string;
  ownTile: string;
  ownList: string;
  inMeeting: boolean;
  ownInMeeting: boolean;
  hostOk: boolean;
  ownOk: boolean;
  frames: number;
  lastFrame: number; // page performance.now() of the last new video frame, 0 if none
  pageNow: number;
  videoGen: number; // increments when Jordan's <video> element is replaced; 0 if absent
}

export interface RunRow {
  scenario: string;
  run: number;
  appliedAt: string;
  firstHostTile: string;
  firstHostList: string;
  firstOwn: string;
  clearedTile: string;
  clearedList: string;
  clearedOwn: string;
  longestFreeze: string;
  resumedAfter: string;
  stillInMeeting: string;
  leftHost: string;
  backHost: string;
}

export type MarkKey = "hostTile" | "hostList" | "ownTile" | "ownList";

function fmtSecs(ms: number): string {
  return (ms / 1000).toFixed(1);
}

const MARK_OF = (s: Sample, key: MarkKey): string => s[key];

function firstMark(samples: Sample[], key: MarkKey, fromTs: number, toTs: number): Sample | null {
  return samples.find((s) => s.ts >= fromTs && s.ts <= toTs && MARK_OF(s, key) !== "") ?? null;
}

/**
 * A tile mark only counts as cleared while the person's tile is present and unmarked;
 * hostList tracks only the list badge (the sampler does not separately record roster-row presence).
 */
export function presentFor(key: MarkKey, s: Sample): boolean {
  if (key === "hostTile") return s.hostOk && s.inMeeting;
  if (key === "hostList") return s.hostOk;
  return s.ownOk && s.ownInMeeting;
}

/**
 * Time from `fromTs` until the first valid sample where the participant is present and
 * unmarked. Labels `(after rejoin)` if ANY valid sample between `fromTs` and that clear
 * sample saw the participant absent (not only the first sample after clear).
 */
export function clearedAfter(samples: Sample[], key: MarkKey, fromTs: number, wasShown: boolean): string {
  if (!wasShown) return "n/a";
  const isHost = key === "hostTile" || key === "hostList";
  const valid = samples.filter((x) => x.ts >= fromTs && (isHost ? x.hostOk : x.ownOk));
  const clearIdx = valid.findIndex((x) => presentFor(key, x) && MARK_OF(x, key) === "");
  if (clearIdx < 0) return "never";
  const s = valid[clearIdx];
  const absentBeforeClear = valid.slice(0, clearIdx).some((x) => !presentFor(key, x));
  const secs = fmtSecs(s.ts - fromTs);
  return absentBeforeClear ? `${secs} (after rejoin)` : secs;
}

/**
 * Longest gap between new video frames on the same video-element timeline during shaping.
 * Failed polls (`!hostOk`) and video-element / counter resets break the chain so neither
 * can fabricate a gap, while live open stalls (`pageNow - lastFrame`) are captured before
 * any reset or departure.
 */
export function computeLongestGapMs(samples: Sample[], appliedTs: number, clearTs: number): number | null {
  let longest = 0;
  let sawValid = false;
  // Seed with the last valid sample immediately before appliedTs if uninterrupted.
  const pre = [...samples].filter((s) => s.ts < appliedTs && s.ts >= appliedTs - 1000).pop();
  let prev: Sample | null = pre && pre.hostOk && pre.lastFrame > 0 ? pre : null;

  for (const s of samples) {
    if (s.ts < appliedTs || s.ts > clearTs) continue;
    if (!s.hostOk || s.lastFrame <= 0) {
      prev = null;
      continue;
    }
    sawValid = true;
    if (s.pageNow > s.lastFrame) {
      longest = Math.max(longest, s.pageNow - s.lastFrame);
    }
    if (prev !== null) {
      const sameTimeline =
        s.videoGen === prev.videoGen &&
        s.frames >= prev.frames &&
        s.lastFrame >= prev.lastFrame &&
        s.pageNow >= prev.pageNow;
      if (sameTimeline && s.frames === prev.frames + 1 && s.lastFrame > prev.lastFrame) {
        // Exactly one frame arrived between samples, so lastFrame - prev.lastFrame is its true gap.
        // Multi-frame jumps during healthy playback are excluded; open stalls are tracked via pageNow - lastFrame.
        longest = Math.max(longest, s.lastFrame - prev.lastFrame);
      }
    }
    prev = s;
  }
  return sawValid ? longest : null;
}

/**
 * First valid recovery sample after `clearTs` where video frames advance, handling both
 * steady timelines and video-element / page-clock resets (`frames > prevValid.frames` OR
 * `lastFrame > prevValid.lastFrame`, or a newly mounted element delivering frames).
 */
export function findVideoResumed(samples: Sample[], clearTs: number): Sample | null {
  const atClear = [...samples].filter((s) => s.ts <= clearTs && s.hostOk && s.lastFrame > 0).pop() ?? null;
  let prevValid: Sample | null = atClear;
  for (const s of samples) {
    if (s.ts < clearTs || !s.hostOk) continue;
    if (prevValid === null) {
      if (s.frames > 0 || s.lastFrame > 0) return s;
      prevValid = s;
      continue;
    }
    const reset =
      (s.videoGen > 0 && prevValid.videoGen > 0 && s.videoGen !== prevValid.videoGen) ||
      s.pageNow < prevValid.pageNow ||
      s.lastFrame < prevValid.lastFrame ||
      s.frames < prevValid.frames;
    if (reset) {
      if (s.frames > 0 || s.lastFrame > 0) return s;
      prevValid = s;
      continue;
    }
    if (s.frames > prevValid.frames || s.lastFrame > prevValid.lastFrame) {
      return s;
    }
    prevValid = s;
  }
  return null;
}

export function summarise(
  scenario: string,
  run: number,
  appliedTs: number,
  clearTs: number,
  samples: Sample[],
): RunRow {
  const rec = samples.filter((s) => s.ts >= clearTs);
  const fTile = firstMark(samples, "hostTile", appliedTs, clearTs);
  const fList = firstMark(samples, "hostList", appliedTs, clearTs);
  const fOwnTile = firstMark(samples, "ownTile", appliedTs, clearTs);
  const fOwnList = firstMark(samples, "ownList", appliedTs, clearTs);
  const fOwn = fOwnTile && fOwnList ? (fOwnTile.ts <= fOwnList.ts ? fOwnTile : fOwnList) : (fOwnTile ?? fOwnList);
  const ownKey: MarkKey = fOwn === fOwnList && fOwn !== null ? "ownList" : "ownTile";
  const longest = computeLongestGapMs(samples, appliedTs, clearTs);
  const left = samples.find((s) => s.ts >= appliedTs && s.hostOk && !s.inMeeting) ?? null;
  const back = left ? samples.find((s) => s.ts > left.ts && s.hostOk && s.inMeeting) ?? null : null;
  const resumed = findVideoResumed(samples, clearTs);
  const lastValid = [...samples].reverse().find((s) => s.hostOk);
  return {
    scenario,
    run,
    appliedAt: new Date(appliedTs).toISOString(),
    firstHostTile: fTile ? `${fmtSecs(fTile.ts - appliedTs)} (${fTile.hostTile})` : "never",
    firstHostList: fList ? `${fmtSecs(fList.ts - appliedTs)} (${fList.hostList})` : "never",
    firstOwn: fOwn ? `${fmtSecs(fOwn.ts - appliedTs)} (${fOwn[ownKey]})` : "never",
    clearedTile: clearedAfter(rec, "hostTile", clearTs, fTile !== null),
    clearedList: clearedAfter(rec, "hostList", clearTs, fList !== null),
    clearedOwn: clearedAfter(rec, ownKey, clearTs, fOwn !== null),
    longestFreeze: longest !== null ? fmtSecs(longest) : "n/a",
    resumedAfter: resumed ? fmtSecs(resumed.ts - clearTs) : "never",
    stillInMeeting: lastValid && lastValid.inMeeting ? "yes" : "no",
    leftHost: left ? fmtSecs(left.ts - appliedTs) : "no",
    backHost: !left ? "no" : back ? fmtSecs(back.ts - clearTs) : "never",
  };
}

export const SUMMARY_HEADER =
  "| scenario | run | shaping applied at | first host tile mark (s after apply) | first host list mark (s) | first own mark (s) | host tile cleared (s after clear) | host list cleared (s) | own cleared (s) | left host view (s after apply) | back in host view (s after clear) | longest frame gap during shaping (s, 250 ms sampling) | video resumed (s after clear) | shaped still in meeting |";
export const SUMMARY_SEP = "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|";

export function rowToMd(r: RunRow): string {
  return `| ${r.scenario} | ${r.run} | ${r.appliedAt} | ${r.firstHostTile} | ${r.firstHostList} | ${r.firstOwn} | ${r.clearedTile} | ${r.clearedList} | ${r.clearedOwn} | ${r.leftHost} | ${r.backHost} | ${r.longestFreeze} | ${r.resumedAfter} | ${r.stillInMeeting} |`;
}
