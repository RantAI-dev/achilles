/**
 * Drives two Chrome browsers over the Chrome DevTools Protocol for the connection-mark
 * measurement (deploy/measure-connection-mark.sh): the host signs in as Alex, the shaped
 * browser as Jordan (ids and mailboxes from the dev fixtures, see seed-dev). Jordan joins
 * the meeting from the real UI; netem shaping is applied from long-lived sidecars that
 * share each target's network namespace. Samples land in samples.csv, per-run results in
 * summary.md inside --out, plus PNG captures.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTcSidecars, removeTcSidecars, TC_LIVEKIT_SIDECAR, TC_SHAPED_SIDECAR, tcSet } from "./connection_mark_tc.ts";

// Jordan Lee, rantai org member; deterministic fixture id (apps/web/src/demo/fixtures/users.json).
const JORDAN_ID = "bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e";
const JORDAN_NAME = "Jordan Lee";
const PASSWORD = "achilles-dev-password";
const MEETING_TITLE = "Weekly operations sync";
const SCENARIO_PARAMS: Record<string, string> = {
  loss10: "loss 10%",
  loss30: "loss 30%",
  rate400: "rate 400kbit",
  cut20: "loss 100%",
};
const SCENARIO_HOLD: Record<string, number> = { loss10: 60, loss30: 60, rate400: 60, cut20: 20 };

interface Opts {
  hostCdp: string;
  shapedCdp: string;
  webOrigin: string;
  out: string;
  scenarios: string[];
  repeat: number;
  holdOverride: number | null;
  recover: number;
  baseline: number;
}

interface Sample {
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
}

function parseArgs(argv: string[]): Opts {
  const get = (flag: string, dflt: string): string => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
  };
  const num = (flag: string, dflt: number): number => {
    const raw = get(flag, "");
    const n = Number(raw);
    return raw !== "" && Number.isFinite(n) ? n : dflt;
  };
  const scenarios = get("--scenarios", "loss10,loss30,rate400,cut20")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s in SCENARIO_PARAMS);
  const holdRaw = get("--hold", "");
  return {
    hostCdp: get("--host-cdp", process.env.CM_HOST_CDP ?? ""),
    shapedCdp: get("--shaped-cdp", process.env.CM_SHAPED_CDP ?? ""),
    webOrigin: get("--web-origin", process.env.CM_WEB_ORIGIN ?? "").replace(/\/$/, ""),
    out: get("--out", join("/tmp", "w3128-worker", `run-${new Date().toISOString().replace(/[:.]/g, "-")}`)),
    scenarios,
    repeat: Math.max(1, Math.floor(num("--repeat", 1))),
    holdOverride: holdRaw !== "" && Number.isFinite(Number(holdRaw)) ? Number(holdRaw) : null,
    recover: num("--recover", 45),
    baseline: num("--baseline", 20),
  };
}

class Cdp {
  private ws: WebSocket;
  private id = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string } };
      if (msg.id === undefined) return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    });
  }

  static async connect(httpBase: string): Promise<Cdp> {
    const base = httpBase.replace(/\/$/, "");
    let targets: { type: string; webSocketDebuggerUrl?: string }[] = [];
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`${base}/json/list`);
        if (res.ok) targets = (await res.json()) as typeof targets;
      } catch { /* Chrome still starting */ }
      if (targets.some((t) => t.webSocketDebuggerUrl)) break;
      await Bun.sleep(1000);
    }
    const target = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!target?.webSocketDebuggerUrl) throw new Error(`no page target at ${base}/json/list`);
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error(`CDP websocket failed for ${base}`)), { once: true });
    });
    return new Cdp(ws);
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      // A wedged renderer never answers; fail the call instead of hanging the run.
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs<T>(expression: string): Promise<T> {
    const res = (await this.call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
    if (res.exceptionDetails) throw new Error(`page JS failed: ${res.exceptionDetails.text ?? "exception"}`);
    return res.result?.value as T;
  }

  async navigate(url: string): Promise<void> {
    await this.call("Page.navigate", { url });
  }

  async screenshot(path: string): Promise<void> {
    const res = (await this.call("Page.captureScreenshot", { format: "png" })) as { data?: string };
    if (res.data) writeFileSync(path, Buffer.from(res.data, "base64"));
  }

  close(): void {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

async function waitFor<T>(label: string, timeoutSec: number, fn: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + timeoutSec * 1000;
  let last: T | null = null;
  while (Date.now() < deadline) {
    // A failed probe (e.g. a CDP timeout) means "not yet", not fatal: keep polling to the deadline.
    last = await fn().catch(() => null);
    if (last !== null) return last;
    await Bun.sleep(500);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const SET_VALUE_JS = (selectorExpr: string, value: string): string =>
  `(() => { const el = ${selectorExpr}; if (!el) return false; ` +
  `const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set; ` +
  `set.call(el, ${JSON.stringify(value)}); ` +
  `el.dispatchEvent(new window.InputEvent("input", { bubbles: true })); ` +
  `el.dispatchEvent(new window.Event("change", { bubbles: true })); return true; })()`;

async function login(cdp: Cdp, origin: string, email: string): Promise<void> {
  // Fill, then wait until the field holds the value: React may not have flushed the
  // input event before the next step, and submitting early signs in with empty fields.
  const fill = async (selector: string, value: string): Promise<void> => {
    await cdp.evalJs(SET_VALUE_JS(`document.querySelector('${selector}')`, value));
    await waitFor(`field ${selector} to hold its value for ${email}`, 10, async () => {
      const v = await cdp.evalJs<string | null>(`document.querySelector('${selector}')?.value ?? null`);
      return v === value ? true : null;
    });
  };
  const shellPresent = async (): Promise<boolean> =>
    cdp.evalJs<boolean>(
      `document.querySelector('input[type="password"]') === null && ` +
      `Array.from(document.querySelectorAll("button")).some((b) => (b.getAttribute("aria-label") || "").startsWith("Meetings"))`,
    );
  // A renderer can wedge after a load or the post-login navigation (evaluations stop
  // answering while the browser process still responds). Reloading recovers it, and the
  // session cookie survives, so each attempt starts by checking for the signed-in shell.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await cdp.navigate(`${origin}/`);
      const state = await waitFor(`login form or signed-in shell for ${email}`, 30, async () => {
        if (await cdp.evalJs<boolean>(`document.querySelector('input[type="email"]') !== null`)) return "form";
        return (await shellPresent()) ? "shell" : null;
      });
      if (state === "shell") return;
      await fill('input[type="email"]', email);
      await fill('input[type="password"]', PASSWORD);
      const clicked = await cdp.evalJs<boolean>(
        `(() => { const b = Array.from(document.querySelectorAll('button')).find((x) => (x.textContent || "").trim() === "Sign in"); if (!b) return false; b.click(); return true; })()`,
      );
      if (!clicked) throw new Error(`no Sign in button for ${email}`);
      await waitFor(`signed-in shell for ${email}`, 30, async () => ((await shellPresent()) ? true : null));
      return;
    } catch (e) {
      if (attempt === 2) throw e;
    }
  }
}

async function createMeeting(cdp: Cdp): Promise<string> {
  const body = JSON.stringify({ kind: "instant", title: MEETING_TITLE, participantIds: [JORDAN_ID], isLobbyEnabled: false });
  const created = await cdp.evalJs<{ status: number; text: string }>(
    `fetch("/v1/meetings", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: ${JSON.stringify(body)} })` +
    `.then(async (r) => ({ status: r.status, text: await r.text() }))`,
  );
  if (created.status !== 201) throw new Error(`create meeting failed (${created.status}): ${created.text.slice(0, 300)}`);
  const parsed = JSON.parse(created.text) as { data?: { id?: string }; id?: string };
  const id = parsed.data?.id ?? parsed.id;
  if (!id) throw new Error(`create meeting returned no id: ${created.text.slice(0, 300)}`);
  return id;
}

async function openMeetingAndJoin(cdp: Cdp, title: string, isHostPage: boolean): Promise<void> {
  await cdp.evalJs(
    `(() => { const b = Array.from(document.querySelectorAll("button")).find((x) => ` +
    `(x.getAttribute("aria-label") || "").startsWith("Meetings") || (x.textContent || "").trim() === "Meetings"); if (b) b.click(); return !!b; })()`,
  );
  await waitFor(`meeting row "${title}"`, 90, async () => {
    const ok = await cdp.evalJs<boolean>(
      `(() => { const b = Array.from(document.querySelectorAll("button")).find((x) => (x.textContent || "").includes(${JSON.stringify(title)})); ` +
      `if (!b) return false; b.click(); return true; })()`,
    );
    return ok ? true : null;
  });
  await waitFor("Join meeting button", 60, async () => {
    const ok = await cdp.evalJs<boolean>(
      `(() => { const b = document.querySelector('button[aria-label="Join meeting"]'); if (!b) return false; b.click(); return true; })()`,
    );
    return ok ? true : null;
  });
  void isHostPage;
  await waitFor("stage tiles after join", 90, async () => {
    const n = await cdp.evalJs<number>(`document.querySelectorAll("[data-participant-id]").length`);
    return n > 0 ? n : null;
  });
}

async function admitWaiting(host: Cdp): Promise<void> {
  await host.evalJs(
    `(() => { const b = document.querySelector('button[aria-label^="Admit "]'); if (b) b.click(); return !!b; })()`,
  );
}

async function ensureParticipantsOpen(host: Cdp): Promise<void> {
  const open = await host.evalJs<boolean>(
    `document.body && document.body.textContent.includes("Participants (")`,
  );
  if (open) return;
  await host.evalJs(
    `(() => { const b = document.querySelector('button[aria-label="Participants"]'); if (b) b.click(); return !!b; })()`,
  );
  await Bun.sleep(1000);
}

/** One sample of a page. mode "host" reads Jordan's marks and installs the frame counter; "own" reads the local marks. */
const SAMPLE_JS = (mode: "host" | "own"): string =>
  `(() => {
  const kindOfText = (t) => t === "Your connection is poor" ? "own-poor" : t === "Poor connection" ? "poor" : t === "Connection lost" ? "lost" : "";
  const tileKind = (tile) => {
    const polite = tile.querySelector('[aria-live="polite"]');
    const labelled = Array.from(tile.querySelectorAll("[aria-label]")).map((x) => x.getAttribute("aria-label") || "");
    const texts = [tile.textContent || "", ...labelled];
    for (const s of texts) {
      if (s.includes("Your connection is poor")) return "own-poor";
      if (s.includes("Connection lost")) return "lost";
    }
    for (const s of texts) if (s.includes("Poor connection")) return "poor";
    return polite ? "" : "";
  };
  const tiles = Array.from(document.querySelectorAll("[data-participant-id]"));
  let hostTile = "", ownTile = "";
  for (const t of tiles) {
    const k = tileKind(t);
    if (!k) continue;
    const mine = (t.textContent || "").includes(${JSON.stringify(JORDAN_NAME)});
    if (k === "own-poor") ownTile = k;
    else if (mine) hostTile = k;
    else if (k === "lost" && t.querySelector('[aria-live="polite"]')) ownTile = k;
  }
  let hostList = "", ownList = "";
  const labels = ["Poor connection", "Connection lost", "Your connection is poor"];
  for (const sp of document.querySelectorAll("span")) {
    const txt = (sp.textContent || "").trim();
    if (!labels.includes(txt)) continue;
    let el = sp, hasName = false, inTile = false;
    for (let i = 0; i < 12 && el; i++) {
      if (el.hasAttribute && el.hasAttribute("data-participant-id")) inTile = true;
      if ((el.textContent || "").includes(${JSON.stringify(JORDAN_NAME)})) hasName = true;
      el = el.parentElement;
    }
    if (inTile) continue;
    const k = kindOfText(txt);
    if (!hasName) continue;
    if (k === "own-poor") ownList = k; else hostList = k;
  }
  let frames = 0, lastFrame = 0;
  if (${JSON.stringify(mode)} === "host") {
    const jt = tiles.find((x) => (x.textContent || "").includes(${JSON.stringify(JORDAN_NAME)}));
    const v = jt ? jt.querySelector("video") : null;
    if (v && typeof v.requestVideoFrameCallback === "function") {
      if (!window.__cmv || window.__cmv.el !== v) {
        window.__cmv = { el: v, count: 0, last: 0 };
        const cb = (now) => { if (window.__cmv && window.__cmv.el === v) { window.__cmv.count++; window.__cmv.last = now; } try { v.requestVideoFrameCallback(cb); } catch (e) {} };
        try { v.requestVideoFrameCallback(cb); } catch (e) {}
      }
    }
    if (window.__cmv) { frames = window.__cmv.count; lastFrame = window.__cmv.last; }
  }
  return {
    hostTile, hostList, ownTile, ownList,
    inMeeting: tiles.some((x) => ${JSON.stringify(mode)} === "host" ? (x.textContent || "").includes(${JSON.stringify(JORDAN_NAME)}) : true),
    frames, lastFrame, pageNow: performance.now(),
  };
})()`;

interface RawSample { hostTile: string; hostList: string; ownTile: string; ownList: string; inMeeting: boolean; frames: number; lastFrame: number; pageNow: number }

async function sampleBoth(host: Cdp, own: Cdp): Promise<Sample> {
  const now = Date.now();
  const h = await host.evalJs<RawSample>(SAMPLE_JS("host")).catch(() => null);
  const o = await own.evalJs<RawSample>(SAMPLE_JS("own")).catch(() => null);
  return {
    ts: now,
    hostTile: h?.hostTile ?? "",
    hostList: h?.hostList ?? "",
    ownTile: o?.ownTile ?? "",
    ownList: o?.ownList ?? "",
    inMeeting: h?.inMeeting ?? false,
    ownInMeeting: o?.inMeeting ?? false,
    hostOk: h !== null,
    ownOk: o !== null,
    frames: h?.frames ?? 0,
    lastFrame: h?.lastFrame ?? 0,
    pageNow: h?.pageNow ?? 0,
  };
}

function fmtSecs(ms: number): string {
  return (ms / 1000).toFixed(1);
}

interface RunRow {
  scenario: string; run: number; appliedAt: string;
  firstHostTile: string; firstHostList: string; firstOwn: string;
  clearedTile: string; clearedList: string; clearedOwn: string;
  longestFreeze: string; resumedAfter: string; stillInMeeting: string;
  leftHost: string; backHost: string;
}

const MARK_OF = (s: Sample, key: "hostTile" | "hostList" | "ownTile" | "ownList"): string => s[key];

function firstMark(samples: Sample[], key: "hostTile" | "hostList" | "ownTile" | "ownList", fromTs: number, toTs: number): Sample | null {
  return samples.find((s) => s.ts >= fromTs && s.ts <= toTs && MARK_OF(s, key) !== "") ?? null;
}

type MarkKey = "hostTile" | "hostList" | "ownTile" | "ownList";

/** A mark only counts as cleared while the person is present in that view and unmarked. */
function presentFor(key: MarkKey, s: Sample): boolean {
  return key === "hostTile" || key === "hostList"
    ? s.hostOk && s.inMeeting
    : s.ownOk && s.ownInMeeting;
}

function clearedAfter(samples: Sample[], key: MarkKey, fromTs: number, wasShown: boolean): string {
  if (!wasShown) return "n/a";
  const valid = samples.filter((x) => x.ts >= fromTs && (key === "hostTile" || key === "hostList" ? x.hostOk : x.ownOk));
  const s = valid.find((x) => presentFor(key, x) && MARK_OF(x, key) === "");
  if (!s) return "never";
  const absentAtClear = valid.length > 0 && !presentFor(key, valid[0]);
  const secs = fmtSecs(s.ts - fromTs);
  return absentAtClear ? `${secs} (after rejoin)` : secs;
}

function summarise(scenario: string, run: number, appliedTs: number, clearTs: number, samples: Sample[]): RunRow {
  const hold = samples.filter((s) => s.ts >= appliedTs && s.ts <= clearTs + 30000);
  const rec = samples.filter((s) => s.ts >= clearTs);
  const fTile = firstMark(samples, "hostTile", appliedTs, clearTs);
  const fList = firstMark(samples, "hostList", appliedTs, clearTs);
  const fOwnTile = firstMark(samples, "ownTile", appliedTs, clearTs);
  const fOwnList = firstMark(samples, "ownList", appliedTs, clearTs);
  const fOwn = fOwnTile && fOwnList ? (fOwnTile.ts <= fOwnList.ts ? fOwnTile : fOwnList) : (fOwnTile ?? fOwnList);
  const ownKey = fOwn === fOwnList && fOwn !== null ? "ownList" : "ownTile";
  // Longest gap between new frames (page clock) inside the shaping window, incl. the trailing open gap.
  // Samples with no valid lastFrame are ignored, and a replaced video element (counter reset) breaks the chain.
  let longest = 0;
  const hs = samples.filter((s) => s.ts >= appliedTs - 2000 && s.ts <= clearTs && s.hostOk && s.lastFrame > 0);
  for (let i = 1; i < hs.length; i++) {
    if (hs[i].frames < hs[i - 1].frames || hs[i].lastFrame < hs[i - 1].lastFrame) continue;
    if (hs[i].lastFrame > hs[i - 1].lastFrame) longest = Math.max(longest, hs[i].lastFrame - hs[i - 1].lastFrame);
  }
  if (hs.length > 0) {
    const last = hs[hs.length - 1];
    if (last.pageNow > last.lastFrame) longest = Math.max(longest, last.pageNow - last.lastFrame);
  }
  const left = samples.find((s) => s.ts >= appliedTs && s.hostOk && !s.inMeeting) ?? null;
  const back = left ? samples.find((s) => s.ts > left.ts && s.hostOk && s.inMeeting) ?? null : null;
  const atClear = [...samples].filter((s) => s.ts <= clearTs && s.hostOk && s.lastFrame > 0).pop();
  const baseFrame = atClear ? atClear.lastFrame : 0;
  const resumed = rec.find((s) => s.hostOk && s.lastFrame > baseFrame);
  const lastSample = samples[samples.length - 1];
  return {
    scenario, run, appliedAt: new Date(appliedTs).toISOString(),
    firstHostTile: fTile ? `${fmtSecs(fTile.ts - appliedTs)} (${fTile.hostTile})` : "never",
    firstHostList: fList ? `${fmtSecs(fList.ts - appliedTs)} (${fList.hostList})` : "never",
    firstOwn: fOwn ? `${fmtSecs(fOwn.ts - appliedTs)} (${fOwn[ownKey]})` : "never",
    clearedTile: clearedAfter(rec, "hostTile", clearTs, fTile !== null),
    clearedList: clearedAfter(rec, "hostList", clearTs, fList !== null),
    clearedOwn: clearedAfter(rec, ownKey, clearTs, fOwn !== null),
    longestFreeze: hs.length ? fmtSecs(longest) : "n/a",
    resumedAfter: resumed ? fmtSecs(resumed.ts - clearTs) : "never",
    stillInMeeting: lastSample && lastSample.inMeeting ? "yes" : "no",
    leftHost: left ? fmtSecs(left.ts - appliedTs) : "no",
    backHost: !left ? "no" : back ? fmtSecs(back.ts - clearTs) : "never",
  };
}

const SUMMARY_HEADER = "| scenario | run | shaping applied at | first host tile mark (s after apply) | first host list mark (s) | first own mark (s) | host tile cleared (s after clear) | host list cleared (s) | own cleared (s) | left host view (s after apply) | back in host view (s after clear) | longest frame gap during shaping (s, 250 ms sampling) | video resumed (s after clear) | shaped still in meeting |";
const SUMMARY_SEP = "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|";

function rowToMd(r: RunRow): string {
  return `| ${r.scenario} | ${r.run} | ${r.appliedAt} | ${r.firstHostTile} | ${r.firstHostList} | ${r.firstOwn} | ${r.clearedTile} | ${r.clearedList} | ${r.clearedOwn} | ${r.leftHost} | ${r.backHost} | ${r.longestFreeze} | ${r.resumedAfter} | ${r.stillInMeeting} |`;
}

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.hostCdp || !opts.shapedCdp || !opts.webOrigin) {
    console.error("driver: --host-cdp, --shaped-cdp and --web-origin are required");
    return 2;
  }
  const shapedContainer = process.env.CM_SHAPED_CONTAINER ?? "";
  const livekitContainer = process.env.CM_LIVEKIT_CONTAINER ?? "";
  const shapedIp = process.env.CM_SHAPED_IP ?? "";
  if (!shapedContainer || !livekitContainer || !shapedIp) {
    console.error("driver: CM_SHAPED_CONTAINER, CM_LIVEKIT_CONTAINER and CM_SHAPED_IP are required");
    return 2;
  }
  mkdirSync(opts.out, { recursive: true });
  const csvPath = join(opts.out, "samples.csv");
  writeFileSync(csvPath, "tsMs,wallIso,scenario,run,phase,event,hostTile,hostList,ownTile,ownList,inMeeting,frames,lastFramePageMs,pageNowMs\n");
  const allSamples: (Sample & { scenario: string; run: number; phase: string })[] = [];
  const logEvent = (scenario: string, run: number, phase: string, event: string, eventStartMs?: number, eventDoneMs?: number): void => {
    const ts = Date.now();
    appendFileSync(csvPath, `${ts},${new Date(ts).toISOString()},${scenario},${run},${phase},${event},,,,,,,${eventStartMs ?? ""},${eventDoneMs ?? ""}\n`);
    console.log(`[driver] ${event} (${scenario} run ${run})`);
  };
  const record = (scenario: string, run: number, phase: string, s: Sample): void => {
    allSamples.push({ ...s, scenario, run, phase });
    appendFileSync(csvPath,
      `${s.ts},${new Date(s.ts).toISOString()},${scenario},${run},${phase},,${s.hostTile},${s.hostList},${s.ownTile},${s.ownList},${s.inMeeting ? 1 : 0},${s.frames},${Math.round(s.lastFrame)},${Math.round(s.pageNow)}\n`);
  };

  const host = await Cdp.connect(opts.hostCdp);
  const own = await Cdp.connect(opts.shapedCdp);
  let sidecarsWanted = false;
  try {
    sidecarsWanted = true;
    await createTcSidecars(shapedContainer, livekitContainer, process.env.CM_IMAGE ?? "achilles-w3128-shaped-chrome:local");
    try {
      await login(host, opts.webOrigin, "alex@rantai.test");
      await login(own, opts.webOrigin, "jordan@rantai.test");
    } catch (e) {
      // Capture both pages before failing: a stuck sign-in is otherwise invisible afterwards.
      await host.screenshot(join(opts.out, "login-failure-host.png")).catch(() => {});
      await own.screenshot(join(opts.out, "login-failure-shaped.png")).catch(() => {});
      for (const [label, page] of [["host", host], ["shaped", own]] as const) {
        const where = await page.evalJs<string>(`location.href + " :: " + document.title`).catch(() => "eval failed");
        console.error(`driver: login failed; ${label} page is at ${where}`);
      }
      throw e;
    }
    await createMeeting(host);
    await openMeetingAndJoin(host, MEETING_TITLE, true);
    await openMeetingAndJoin(own, MEETING_TITLE, false);
    // Admit Jordan if the lobby caught them; poll while both settle.
    await waitFor("Jordan's tile on the host stage", 120, async () => {
      await admitWaiting(host);
      const s = await sampleBoth(host, own).catch(() => null);
      return s && s.inMeeting && s.frames > 5 ? s : null;
    });
    await ensureParticipantsOpen(host);
    await tcSet(null, TC_SHAPED_SIDECAR, TC_LIVEKIT_SIDECAR, shapedIp);
    logEvent("baseline", 0, "baseline", "shaping cleared (baseline)");

    const runSamples = async (scenario: string, run: number, phase: string, seconds: number, onFirstMark?: () => Promise<void>): Promise<void> => {
      const end = Date.now() + seconds * 1000;
      let fired = false;
      while (Date.now() < end) {
        const t0 = Date.now();
        const s = await sampleBoth(host, own);
        record(scenario, run, phase, s);
        if (!fired && onFirstMark && s.hostTile !== "") { fired = true; await onFirstMark(); }
        const wait = 250 - (Date.now() - t0);
        if (wait > 0) await Bun.sleep(wait);
      }
    };

    await runSamples("baseline", 0, "baseline", opts.baseline);

    const rows: RunRow[] = [];
    for (let run = 1; run <= opts.repeat; run++) {
      for (const scenario of opts.scenarios) {
        const hold = opts.holdOverride ?? SCENARIO_HOLD[scenario] ?? 60;
        const stamp = `${scenario}-r${run}`;
        const shotAtFirstMark = async (): Promise<void> => {
          await host.screenshot(join(opts.out, `${stamp}-firstmark-host.png`)).catch(() => {});
          await own.screenshot(join(opts.out, `${stamp}-firstmark-shaped.png`)).catch(() => {});
        };
        const appliedStamp = await tcSet(SCENARIO_PARAMS[scenario], TC_SHAPED_SIDECAR, TC_LIVEKIT_SIDECAR, shapedIp);
        const appliedTs = appliedStamp.doneAt;
        logEvent(scenario, run, "hold", `shaping applied ${SCENARIO_PARAMS[scenario]}`, appliedStamp.startedAt, appliedStamp.doneAt);
        const mark = allSamples.length;
        await runSamples(scenario, run, "hold", hold, shotAtFirstMark);
        const clearStamp = await tcSet("delay 0ms", TC_SHAPED_SIDECAR, TC_LIVEKIT_SIDECAR, shapedIp);
        const clearTs = clearStamp.doneAt;
        logEvent(scenario, run, "recover", "shaping cleared", clearStamp.startedAt, clearStamp.doneAt);
        await runSamples(scenario, run, "recover", opts.recover);
        await host.screenshot(join(opts.out, `${stamp}-recovery-host.png`)).catch(() => {});
        await own.screenshot(join(opts.out, `${stamp}-recovery-shaped.png`)).catch(() => {});
        const slice = allSamples.slice(mark).map((s) => ({ ts: s.ts, hostTile: s.hostTile, hostList: s.hostList, ownTile: s.ownTile, ownList: s.ownList, inMeeting: s.inMeeting, ownInMeeting: s.ownInMeeting, hostOk: s.hostOk, ownOk: s.ownOk, frames: s.frames, lastFrame: s.lastFrame, pageNow: s.pageNow }));
        rows.push(summarise(scenario, run, appliedTs, clearTs, slice));
      }
    }

    const md = `# Connection mark measurement\n\n${SUMMARY_HEADER}\n${SUMMARY_SEP}\n${rows.map(rowToMd).join("\n")}\n`;
    writeFileSync(join(opts.out, "summary.md"), md);
    console.log(md);
    const expected = opts.repeat * opts.scenarios.length;
    return rows.length === expected ? 0 : 1;
  } finally {
    if (sidecarsWanted) await removeTcSidecars();
    host.close();
    own.close();
  }
}

process.exit(await main());
