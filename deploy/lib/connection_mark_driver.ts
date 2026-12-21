/**
 * Drives two Chrome browsers over the Chrome DevTools Protocol for the connection-mark
 * measurement (deploy/measure-connection-mark.sh): the host signs in as Alex, the shaped
 * browser as Jordan (ids and mailboxes from the dev fixtures, see seed-dev). Jordan joins
 * the meeting from the real UI; netem shaping is applied from long-lived sidecars that
 * share each target's network namespace. Samples land in samples.csv, per-run results in
 * summary.md inside --out, plus PNG captures.
 */
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTcSidecars, removeTcSidecars, tcSet } from "./connection_mark_tc.ts";
import { rowToMd, type RunRow, type Sample, summarise, SUMMARY_HEADER, SUMMARY_SEP } from "./connection_mark_summary.ts";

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

function parseArgs(argv: string[]): Opts {
  const get = (flag: string, dflt: string): string => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
  };
  const num = (flag: string, dflt: number): number => {
    const raw = get(flag, "");
    const n = Number(raw);
    return raw !== "" && Number.isFinite(n) ? n : dflt;
  };
  const rawScenarios = get("--scenarios", "loss10,loss30,rate400,cut20")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const unknown = rawScenarios.filter((s) => !Object.prototype.hasOwnProperty.call(SCENARIO_PARAMS, s));
  if (unknown.length > 0) {
    throw new Error(
      `unknown scenario(s): ${unknown.join(", ")} (valid: ${Object.keys(SCENARIO_PARAMS).join(", ")})`,
    );
  }
  if (rawScenarios.length === 0) {
    throw new Error(
      `--scenarios resolved to an empty list (valid: ${Object.keys(SCENARIO_PARAMS).join(", ")})`,
    );
  }
  const holdRaw = get("--hold", "");
  const outArg = get("--out", "");
  return {
    hostCdp: get("--host-cdp", process.env.CM_HOST_CDP ?? ""),
    shapedCdp: get("--shaped-cdp", process.env.CM_SHAPED_CDP ?? ""),
    webOrigin: get("--web-origin", process.env.CM_WEB_ORIGIN ?? "").replace(/\/$/, ""),
    out: outArg || mkdtempSync(join(tmpdir(), "achilles-cm-out-")),
    scenarios: rawScenarios,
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

  call(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<unknown> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      // A wedged renderer never answers; fail the call instead of hanging the run.
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, Math.max(100, timeoutMs));
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs<T>(expression: string, timeoutMs = 15000): Promise<T> {
    const res = (await this.call(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      timeoutMs,
    )) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
    if (res.exceptionDetails) throw new Error(`page JS failed: ${res.exceptionDetails.text ?? "exception"}`);
    return res.result?.value as T;
  }

  async navigate(url: string): Promise<void> {
    await this.call("Page.navigate", { url });
  }

  async screenshot(path: string, timeoutMs = 15000): Promise<void> {
    const res = (await this.call("Page.captureScreenshot", { format: "png" }, timeoutMs)) as { data?: string };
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

async function openMeetingAndJoin(cdp: Cdp, title: string): Promise<void> {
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

async function ensureParticipantsOpen(page: Cdp): Promise<void> {
  const open = await page.evalJs<boolean>(
    `document.body && document.body.textContent.includes("Participants (")`,
  );
  if (open) return;
  await page.evalJs(
    `(() => { const b = document.querySelector('button[aria-label="Participants"]'); if (b) b.click(); return !!b; })()`,
  );
  await Bun.sleep(1000);
}

/**
 * One sample of a page. On `mode === "host"`, Jordan's tile and participant-list row write
 * strictly to `hostTile`/`hostList` and the video frame counter tracks Jordan's `<video>`.
 * On `mode === "own"`, Jordan's own tile and participant-list row write strictly to
 * `ownTile`/`ownList` (including local `"Connection lost"`).
 */
const SAMPLE_JS = (mode: "host" | "own"): string =>
  `(() => {
  const isOwn = ${JSON.stringify(mode)} === "own";
  const isJordanTile = (tile) =>
    tile.getAttribute("data-participant-id") === ${JSON.stringify(JORDAN_ID)} ||
    (tile.textContent || "").includes(${JSON.stringify(JORDAN_NAME)});
  const kindOfText = (t) =>
    t === "Your connection is poor" ? "own-poor" :
    t === "Poor connection" ? "poor" :
    t === "Connection lost" ? "lost" : "";
  const tileKind = (tile) => {
    const labelled = Array.from(tile.querySelectorAll("[aria-label]")).map((x) => x.getAttribute("aria-label") || "");
    const texts = [tile.textContent || "", ...labelled];
    for (const s of texts) {
      if (s.includes("Your connection is poor")) return "own-poor";
      if (s.includes("Connection lost")) return "lost";
    }
    for (const s of texts) if (s.includes("Poor connection")) return "poor";
    return "";
  };
  const tiles = Array.from(document.querySelectorAll("[data-participant-id]"));
  let hostTile = "", ownTile = "";
  for (const t of tiles) {
    if (!isJordanTile(t)) continue;
    const k = tileKind(t);
    if (!k) continue;
    if (isOwn) ownTile = k;
    else hostTile = k;
  }
  let hostList = "", ownList = "";
  const labels = ["Poor connection", "Connection lost", "Your connection is poor"];
  for (const sp of document.querySelectorAll("span")) {
    if (sp.children.length > 0) continue;
    const txt = (sp.textContent || "").trim();
    if (!labels.includes(txt)) continue;
    if (sp.closest("[data-participant-id]")) continue;
    // Walk up only to this participant's row container (first ancestor holding <p> name/status),
    // never to the shared list container that holds other participants' names.
    let el = sp.parentElement, hasName = false;
    for (let i = 0; i < 4 && el; i++) {
      const hasP = Array.from(el.children).some((c) => c.tagName === "P");
      if (hasP) {
        hasName = (el.textContent || "").includes(${JSON.stringify(JORDAN_NAME)});
        break;
      }
      el = el.parentElement;
    }
    if (!hasName) continue;
    const k = kindOfText(txt);
    if (isOwn) ownList = k;
    else hostList = k;
  }
  let frames = 0, lastFrame = 0, videoGen = 0;
  if (!isOwn) {
    const jt = tiles.find((x) => isJordanTile(x));
    const v = jt ? jt.querySelector("video") : null;
    if (v && typeof v.requestVideoFrameCallback === "function") {
      if (!window.__cmv || window.__cmv.el !== v) {
        window.__cmvGen = (window.__cmvGen || 0) + 1;
        window.__cmv = { el: v, gen: window.__cmvGen, count: 0, last: 0 };
        const cb = (now) => {
          if (window.__cmv && window.__cmv.el === v) { window.__cmv.count++; window.__cmv.last = now; }
          try { v.requestVideoFrameCallback(cb); } catch (e) {}
        };
        try { v.requestVideoFrameCallback(cb); } catch (e) {}
      }
      frames = window.__cmv.count;
      lastFrame = window.__cmv.last;
      videoGen = window.__cmv.gen;
    }
  }
  return {
    hostTile, hostList, ownTile, ownList,
    inMeeting: tiles.some((x) => isJordanTile(x)),
    frames, lastFrame, videoGen, pageNow: performance.now(),
  };
})()`;

interface RawSample {
  hostTile: string;
  hostList: string;
  ownTile: string;
  ownList: string;
  inMeeting: boolean;
  frames: number;
  lastFrame: number;
  videoGen: number;
  pageNow: number;
}

async function sampleBoth(host: Cdp, own: Cdp, timeoutMs = 15000): Promise<Sample> {
  const now = Date.now();
  const [h, o] = await Promise.all([
    host.evalJs<RawSample>(SAMPLE_JS("host"), timeoutMs).catch(() => null),
    own.evalJs<RawSample>(SAMPLE_JS("own"), timeoutMs).catch(() => null),
  ]);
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
    videoGen: h?.videoGen ?? 0,
    pageNow: h?.pageNow ?? 0,
  };
}

async function main(): Promise<number> {
  let opts: Opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`driver: ${(e as Error).message}`);
    return 2;
  }
  if (!opts.hostCdp || !opts.shapedCdp || !opts.webOrigin) {
    console.error("driver: --host-cdp, --shaped-cdp and --web-origin are required");
    return 2;
  }
  const shapedContainer = process.env.CM_SHAPED_CONTAINER ?? "";
  const livekitContainer = process.env.CM_LIVEKIT_CONTAINER ?? "";
  const shapedSidecar = process.env.CM_TC_SHAPED_SIDECAR ?? "";
  const livekitSidecar = process.env.CM_TC_LIVEKIT_SIDECAR ?? "";
  const createdSidecarsFile = process.env.CM_CREATED_SIDECARS_FILE || undefined;
  const shapedIp = process.env.CM_SHAPED_IP ?? "";
  if (!shapedContainer || !livekitContainer || !shapedSidecar || !livekitSidecar || !shapedIp) {
    console.error(
      "driver: CM_SHAPED_CONTAINER, CM_LIVEKIT_CONTAINER, CM_TC_SHAPED_SIDECAR, CM_TC_LIVEKIT_SIDECAR and CM_SHAPED_IP are required",
    );
    return 2;
  }
  mkdirSync(opts.out, { recursive: true });
  const csvPath = join(opts.out, "samples.csv");
  writeFileSync(
    csvPath,
    "tsMs,wallIso,scenario,run,phase,event,hostOk,ownOk,hostTile,hostList,ownTile,ownList,inMeeting,ownInMeeting,frames,lastFramePageMs,pageNowMs\n",
  );
  const allSamples: (Sample & { scenario: string; run: number; phase: string })[] = [];
  const logEvent = (
    scenario: string,
    run: number,
    phase: string,
    event: string,
    eventStartMs?: number,
    eventDoneMs?: number,
  ): void => {
    const ts = Date.now();
    const cols = [
      ts, new Date(ts).toISOString(), scenario, run, phase, event,
      "", "", "", "", "", "", "", "", "",
      eventStartMs ?? "", eventDoneMs ?? "",
    ];
    appendFileSync(csvPath, `${cols.join(",")}\n`);
    console.log(`[driver] ${event} (${scenario} run ${run})`);
  };
  const record = (scenario: string, run: number, phase: string, s: Sample): void => {
    allSamples.push({ ...s, scenario, run, phase });
    const cols = [
      s.ts, new Date(s.ts).toISOString(), scenario, run, phase, "",
      s.hostOk ? 1 : 0, s.ownOk ? 1 : 0,
      s.hostTile, s.hostList, s.ownTile, s.ownList,
      s.inMeeting ? 1 : 0, s.ownInMeeting ? 1 : 0,
      s.frames, Math.round(s.lastFrame), Math.round(s.pageNow),
    ];
    appendFileSync(csvPath, `${cols.join(",")}\n`);
  };

  const host = await Cdp.connect(opts.hostCdp);
  const own = await Cdp.connect(opts.shapedCdp);
  const createdSidecars: string[] = [];
  try {
    await createTcSidecars(
      shapedSidecar,
      livekitSidecar,
      shapedContainer,
      livekitContainer,
      process.env.CM_IMAGE ?? "achilles-w3128-shaped-chrome:local",
      createdSidecars,
      createdSidecarsFile,
      process.env.CM_RUN_TOKEN || undefined,
    );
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
    await openMeetingAndJoin(host, MEETING_TITLE);
    await openMeetingAndJoin(own, MEETING_TITLE);
    // Admit Jordan if the lobby caught them; poll while both settle.
    await waitFor("Jordan's tile on the host stage", 120, async () => {
      await admitWaiting(host);
      const s = await sampleBoth(host, own).catch(() => null);
      return s && s.inMeeting && s.frames > 5 ? s : null;
    });
    await ensureParticipantsOpen(host);
    await ensureParticipantsOpen(own);
    const baseClear = await tcSet(null, shapedSidecar, livekitSidecar, shapedIp);
    logEvent("baseline", 0, "baseline", "shaping cleared (baseline)", baseClear.startedAt, baseClear.doneAt);

    const runSamples = async (
      scenario: string,
      run: number,
      phase: string,
      deadlineMs: number,
      onFirstMark?: (remainingMs: number) => Promise<void>,
    ): Promise<void> => {
      let fired = false;
      while (true) {
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) break;
        const t0 = Date.now();
        const s = await sampleBoth(host, own, Math.min(15000, remaining));
        record(scenario, run, phase, s);
        const afterSample = deadlineMs - Date.now();
        if (!fired && onFirstMark && s.hostTile !== "" && afterSample > 500) {
          fired = true;
          await onFirstMark(afterSample);
        }
        const wait = Math.min(250 - (Date.now() - t0), deadlineMs - Date.now());
        if (wait > 0) await Bun.sleep(wait);
      }
    };

    await runSamples("baseline", 0, "baseline", Date.now() + opts.baseline * 1000);

    const rows: RunRow[] = [];
    for (let run = 1; run <= opts.repeat; run++) {
      for (const scenario of opts.scenarios) {
        const holdSec = opts.holdOverride ?? SCENARIO_HOLD[scenario] ?? 60;
        const stamp = `${scenario}-r${run}`;
        const shotAtFirstMark = async (remainingMs: number): Promise<void> => {
          // Bound screenshots so slow captures never delay clearing past appliedTs + holdMs.
          const shotTimeout = Math.min(3000, Math.max(250, remainingMs - 250));
          await Promise.allSettled([
            host.screenshot(join(opts.out, `${stamp}-firstmark-host.png`), shotTimeout),
            own.screenshot(join(opts.out, `${stamp}-firstmark-shaped.png`), shotTimeout),
          ]);
        };
        const mark = allSamples.length;
        const appliedStamp = await tcSet(SCENARIO_PARAMS[scenario], shapedSidecar, livekitSidecar, shapedIp);
        const appliedTs = appliedStamp.doneAt;
        logEvent(scenario, run, "hold", `shaping applied ${SCENARIO_PARAMS[scenario]}`, appliedStamp.startedAt, appliedStamp.doneAt);
        await runSamples(scenario, run, "hold", appliedTs + holdSec * 1000, shotAtFirstMark);
        const clearStamp = await tcSet(null, shapedSidecar, livekitSidecar, shapedIp);
        const clearTs = clearStamp.doneAt;
        console.log(
          `[driver] tc cleared (${scenario} run ${run}): shaped="${(clearStamp.qdiscShaped ?? "").replace(/\s+/g, " ")}" livekit="${(clearStamp.qdiscLivekit ?? "").replace(/\s+/g, " ")}"`,
        );
        logEvent(scenario, run, "recover", "shaping cleared", clearStamp.startedAt, clearStamp.doneAt);
        await runSamples(scenario, run, "recover", clearTs + opts.recover * 1000);
        await Promise.allSettled([
          host.screenshot(join(opts.out, `${stamp}-recovery-host.png`), 15000),
          own.screenshot(join(opts.out, `${stamp}-recovery-shaped.png`), 15000),
        ]);
        const slice: Sample[] = allSamples.slice(Math.max(0, mark - 1)).map((s) => ({
          ts: s.ts, hostTile: s.hostTile, hostList: s.hostList, ownTile: s.ownTile, ownList: s.ownList,
          inMeeting: s.inMeeting, ownInMeeting: s.ownInMeeting, hostOk: s.hostOk, ownOk: s.ownOk,
          frames: s.frames, lastFrame: s.lastFrame, videoGen: s.videoGen, pageNow: s.pageNow,
        }));
        rows.push(summarise(scenario, run, appliedTs, clearTs, slice));
      }
    }

    const md = `# Connection mark measurement\n\n${SUMMARY_HEADER}\n${SUMMARY_SEP}\n${rows.map(rowToMd).join("\n")}\n`;
    writeFileSync(join(opts.out, "summary.md"), md);
    console.log(md);
    const expected = opts.repeat * opts.scenarios.length;
    return rows.length === expected ? 0 : 1;
  } finally {
    await removeTcSidecars(createdSidecars);
    host.close();
    own.close();
  }
}

process.exit(await main());
