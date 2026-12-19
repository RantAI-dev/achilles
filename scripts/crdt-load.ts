// Load check for the document sync socket (docs/realtime.md "Document socket"). Opens many
// document sockets with real Yjs edits, measures ACK and peer-arrival latency, checks that every
// member of a document converges, and can grow one large document or watch a mass revocation.
// One JSON summary line goes to stdout per run; progress goes to stderr and never carries a
// credential, cookie, ticket, email, or session id. Transport lives in crdt-load-client.ts.
//
// Usage: bun scripts/crdt-load.ts <command> [options]
//   Common: --base URL (required) · --accounts FILE (required; JSON list of
//     {"emailFile","passwordFile"}, one value per file, read only inside the login)
//     · --origin ORIGIN (default: the base URL's origin) · --insecure (self-signed TLS)
//     · --fresh-ip (a distinct X-Forwarded-For per login/socket; only a server that trusts
//       this host as a proxy honours it, e.g. a local contract server)
//   setup:    --ids FILE (required, written as ids are created) · --docs N · --space-name NAME
//             · --prefix TITLE · --space-id ID adds to an existing Space · --no-space (for revoke --group)
//   step:     --ids FILE · --docs N · --editors-per-doc N · --edits-per-sec R (per document)
//             · --busy-docs N --busy-edits-per-sec R · --duration SECONDS
//             · --stop-p95-ack-ms MS · --stop-unexpected-close-percent P · --stop-ready-fails N
//   grow:     --asset ID · --target-bytes N · --editors N · --timeout SECONDS
//   revoke:   --ids FILE · --docs N · --victim-index I removes that account from the Space;
//             --group instead deletes, back to back, the editor grants of a group holding every
//             other account, and watches all of their sockets close
//   cleanup:  --ids FILE (trash, then permanently delete each recorded document by id)
import { readFileSync } from "node:fs";

import * as Y from "../apps/web/node_modules/yjs";

import {
  Api,
  appendWords,
  docText,
  hashOf,
  joinDoc,
  latencyStats,
  log,
  Refused,
  SENTENCES,
  type AccountFile,
  type DocClient,
  type DocEvents,
  type Session,
  type SharedState,
} from "./crdt-load-client.ts";

export const USAGE = `usage: bun scripts/crdt-load.ts <setup|step|grow|revoke|cleanup> --base URL --accounts FILE [options]
See the header comment of this file for every option.`;

export interface Opts {
  command: string;
  base: string;
  origin: string;
  insecure: boolean;
  freshIp: boolean;
  accountsFile: string;
  idsFile: string;
  values: Record<string, string>;
}

function camel(name: string): string {
  return name.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

/** Parses argv: the first bare word is the command; the rest are --flag value pairs (or bare --flag). */
export function parseArgs(argv: string[]): Opts {
  const values: Record<string, string> = {};
  let command = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      if (!command) command = arg;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values[camel(arg.slice(2))] = next;
      i += 1;
    } else {
      values[camel(arg.slice(2))] = "true";
    }
  }
  const base = values.base ?? "";
  return {
    command,
    base: base.replace(/\/$/, ""),
    origin: values.origin ?? (base ? new URL(base).origin : ""),
    insecure: values.insecure === "true",
    freshIp: values.freshIp === "true",
    accountsFile: values.accounts ?? "",
    idsFile: values.ids ?? "",
    values,
  };
}

function num(opts: Opts, name: string, fallback: number): number {
  const raw = opts.values[camel(name)];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`--${name} needs a number, got '${raw}'`);
  return parsed;
}

interface IdsFile {
  spaceId: string;
  spaceName: string;
  assetIds: string[];
  createdAt: string;
}

function readIds(opts: Opts): IdsFile {
  if (!opts.idsFile) throw new Error("--ids FILE is required");
  return JSON.parse(readFileSync(opts.idsFile, "utf8")) as IdsFile;
}

async function withSessions<T>(opts: Opts, run: (api: Api, sessions: Session[]) => Promise<T>): Promise<T> {
  if (!opts.base) throw new Error(USAGE);
  if (!opts.accountsFile) throw new Error("--accounts FILE is required");
  const api = new Api(opts.base, opts.origin, opts.insecure, opts.freshIp);
  const files = JSON.parse(readFileSync(opts.accountsFile, "utf8")) as AccountFile[];
  if (!Array.isArray(files) || files.length === 0) throw new Error("--accounts must list at least one account");
  const sessions: Session[] = [];
  try {
    for (let i = 0; i < files.length; i += 1) {
      sessions.push(await api.login(i, files[i]));
      log(`account ${i} signed in`);
    }
    return await run(api, sessions);
  } finally {
    for (const session of sessions) await api.logout(session);
    log("signed out");
  }
}

function joinOptions(opts: Opts): { insecure: boolean; freshIp: boolean } {
  return { insecure: opts.insecure, freshIp: opts.freshIp };
}

/** Shared counters for one run; `running` gates what counts as an unexpected close. */
interface Counters {
  ackSamples: number[];
  peerSamples: number[];
  pendingPeer: Map<string, number>;
  byCloseCode: Record<string, number>;
  unexpectedCloses: number;
  running: boolean;
}

function newCounters(): Counters {
  return { ackSamples: [], peerSamples: [], pendingPeer: new Map(), byCloseCode: {}, unexpectedCloses: 0, running: true };
}

function eventsFor(counters: Counters): DocEvents {
  return {
    onAckLatency: (ms) => counters.ackSamples.push(ms),
    onPeerArrival: (hash) => {
      const sentAt = counters.pendingPeer.get(hash);
      if (sentAt === undefined) return;
      counters.pendingPeer.delete(hash);
      counters.peerSamples.push(performance.now() - sentAt);
    },
    onClose: (code, joined) => {
      counters.byCloseCode[String(code)] = (counters.byCloseCode[String(code)] ?? 0) + 1;
      if (counters.running && joined) counters.unexpectedCloses += 1;
    },
  };
}

function quietEvents(): DocEvents {
  return { onAckLatency: () => {}, onPeerArrival: () => {}, onClose: () => {} };
}

// ---- setup: one new Space (every other account a member) and numbered documents, ids recorded

async function commandSetup(opts: Opts): Promise<Record<string, unknown>> {
  if (!opts.idsFile) throw new Error("--ids FILE is required for setup");
  const wanted = Math.round(num(opts, "docs", 1));
  const prefix = opts.values.prefix ?? "Customer interviews synthesis";
  return withSessions(opts, async (api, sessions) => {
    const owner = sessions[0];
    let ids: IdsFile;
    if (opts.values.spaceId) {
      ids = { spaceId: opts.values.spaceId, spaceName: "", assetIds: [], createdAt: new Date().toISOString() };
      try {
        ids = readIds(opts);
        ids.spaceId = opts.values.spaceId;
      } catch {
        // No ids file yet: keep the given Space id and start the list.
      }
    } else if (opts.values.noSpace === "true") {
      ids = { spaceId: "", spaceName: "", assetIds: [], createdAt: new Date().toISOString() };
    } else {
      const created = await api.call(owner, "POST", "/v1/workspace/spaces", {
        name: opts.values.spaceName ?? "Fieldwork programme",
        visibility: "private",
        defaultAccess: "edit",
        managerIds: [owner.userId],
        memberIds: sessions.slice(1).map((s) => s.userId),
      });
      if (created.status !== 201) throw new Error(`create space answered ${created.status}`);
      const space = created.json as { id: string; name: string };
      ids = { spaceId: space.id, spaceName: space.name, assetIds: [], createdAt: new Date().toISOString() };
      log("space created");
    }
    for (let i = 0; i < wanted; i += 1) {
      const body = ids.spaceId ? { kind: "doc", title: `${prefix} ${ids.assetIds.length + 1}`, spaceId: ids.spaceId } : { kind: "doc", title: `${prefix} ${ids.assetIds.length + 1}` };
      const res = await api.call(owner, "POST", "/v1/workspace/assets", body);
      if (res.status !== 201) throw new Error(`create document ${ids.assetIds.length + 1} answered ${res.status}`);
      ids.assetIds.push((res.json as { id: string }).id);
      await Bun.write(opts.idsFile, JSON.stringify(ids, null, 2));
    }
    log(`recorded ${ids.assetIds.length} documents`);
    return { command: "setup", spaceId: ids.spaceId, documentsRecorded: ids.assetIds.length, documentsCreated: wanted };
  });
}

// ---- step: join editors to documents, edit at a steady rate, then judge convergence

interface StepDoc {
  members: DocClient[];
  shared: SharedState | undefined;
  nextDue: number;
  intervalMs: number;
  editorIndex: number;
}

async function commandStep(opts: Opts): Promise<Record<string, unknown>> {
  const ids = readIds(opts);
  const docCount = Math.min(Math.round(num(opts, "docs", ids.assetIds.length)), ids.assetIds.length);
  const editorsPerDoc = Math.max(1, Math.round(num(opts, "editors-per-doc", 1)));
  const durationSec = num(opts, "duration", 60);
  const busyDocs = Math.min(docCount, Math.max(0, Math.round(num(opts, "busy-docs", 0))));
  const stopP95Ms = num(opts, "stop-p95-ack-ms", 2000);
  const stopPercent = num(opts, "stop-unexpected-close-percent", 1);
  const stopReadyFails = Math.max(1, Math.round(num(opts, "stop-ready-fails", 3)));

  return withSessions(opts, async (api, sessions) => {
    const counters = newCounters();
    const refusalCodes: Record<string, number> = {};
    let socketsOpened = 0;
    let socketsRefused = 0;
    let editsSent = 0;
    let editSeq = 0;
    const docs: StepDoc[] = [];
    const startedAt = performance.now();

    for (let d = 0; d < docCount; d += 1) {
      const rate = d < busyDocs ? num(opts, "busy-edits-per-sec", 10) : num(opts, "edits-per-sec", 1);
      const ctx: StepDoc = {
        members: [],
        shared: undefined,
        nextDue: performance.now(),
        intervalMs: Math.max(10, 1000 / Math.max(0.1, rate)),
        editorIndex: 0,
      };
      for (let e = 0; e < editorsPerDoc; e += 1) {
        const session = sessions[(d * editorsPerDoc + e) % sessions.length];
        try {
          const joined = await joinDoc(api, joinOptions(opts), session, ids.assetIds[d], ctx.shared, eventsFor(counters));
          ctx.shared = joined.shared;
          ctx.members.push(joined.client);
          socketsOpened += 1;
        } catch (err) {
          socketsRefused += 1;
          const detail = err instanceof Refused ? err.detail : "join_error";
          refusalCodes[detail] = (refusalCodes[detail] ?? 0) + 1;
        }
      }
      docs.push(ctx);
    }
    const joinMs = Math.round(performance.now() - startedAt);
    log(`joined: opened=${socketsOpened} refused=${socketsRefused} in ${joinMs} ms`);

    let stopReason = "duration";
    let readyStreak = 0;
    let readyPeak = 0;
    const readyWatch = (async () => {
      while (counters.running) {
        readyStreak = (await api.ready()) ? 0 : readyStreak + 1;
        readyPeak = Math.max(readyPeak, readyStreak);
        await Bun.sleep(10_000);
      }
    })();
    readyWatch.catch(() => {});

    const deadline = performance.now() + durationSec * 1000;
    while (performance.now() < deadline) {
      const now = performance.now();
      for (const ctx of docs) {
        const editors = ctx.members.filter((m) => m.role === "editor" && m.isOpen());
        if (editors.length === 0) continue;
        while (now >= ctx.nextDue) {
          const editor = editors[ctx.editorIndex % editors.length];
          ctx.editorIndex += 1;
          editSeq += 1;
          const text = `${SENTENCES[editSeq % SENTENCES.length]} (note ${editSeq})`;
          editor.sendEdit(
            () => appendWords(editor.doc, text),
            (update) => counters.pendingPeer.set(hashOf(update), performance.now()),
          );
          editsSent += 1;
          ctx.nextDue += ctx.intervalMs;
          if (ctx.nextDue < now - 1000) ctx.nextDue = now;
        }
      }
      if (counters.unexpectedCloses > 0 && socketsOpened > 0 && (counters.unexpectedCloses / socketsOpened) * 100 > stopPercent) {
        stopReason = `unexpected_closes_over_${stopPercent}percent`;
        break;
      }
      if (readyStreak >= stopReadyFails) {
        stopReason = "ready_not_ok";
        break;
      }
      if (counters.ackSamples.length >= 20 && latencyStats(counters.ackSamples).p95 > stopP95Ms) {
        stopReason = `p95_ack_over_${stopP95Ms}ms`;
        break;
      }
      await Bun.sleep(50);
    }
    counters.running = false;
    const runMs = Math.round(performance.now() - startedAt);

    // Drain: members should receive the last edits before convergence is judged.
    const drainDeadline = performance.now() + 20_000;
    while (performance.now() < drainDeadline) {
      const quiet = docs.every((ctx) => {
        const latest = Math.max(0, ...ctx.members.map((m) => m.lastRemoteAt));
        return ctx.members.every((m) => m.inflight === 0) && performance.now() - latest > 2000;
      });
      if (quiet) break;
      await Bun.sleep(250);
    }

    let convergedDocs = 0;
    let docsWithMembers = 0;
    const roles: Record<string, number> = {};
    for (const ctx of docs) {
      for (const m of ctx.members) roles[m.role] = (roles[m.role] ?? 0) + 1;
      const open = ctx.members.filter((m) => m.isOpen());
      if (open.length < 2) continue;
      docsWithMembers += 1;
      const first = Y.snapshot(open[0].doc);
      if (open.every((m) => Y.equalSnapshots(first, Y.snapshot(m.doc)))) convergedDocs += 1;
    }
    for (const ctx of docs) for (const m of ctx.members) m.close();

    return {
      command: "step",
      docsRequested: docCount,
      editorsRequestedPerDoc: editorsPerDoc,
      socketsOpened,
      socketsRefused,
      refusalCodes,
      unexpectedCloses: counters.unexpectedCloses,
      byCloseCode: counters.byCloseCode,
      editsSent,
      ack: latencyStats(counters.ackSamples),
      peer: latencyStats(counters.peerSamples),
      readyFailPeak: readyPeak,
      roles,
      convergedDocs,
      docsWithAtLeastTwoMembers: docsWithMembers,
      allConverged: docsWithMembers > 0 && convergedDocs === docsWithMembers,
      stopReason,
      durationMs: runMs,
      joinMs,
    };
  });
}

// ---- grow: one document to a target text size through ordinary ACKed updates

async function commandGrow(opts: Opts): Promise<Record<string, unknown>> {
  const assetId = opts.values.asset;
  if (!assetId) throw new Error("--asset ID is required for grow");
  const targetBytes = Math.round(num(opts, "target-bytes", 2_000_000));
  const editorsWanted = Math.max(1, Math.round(num(opts, "editors", 1)));
  const timeoutMs = num(opts, "timeout", 600) * 1000;
  return withSessions(opts, async (api, sessions) => {
    const counters = newCounters();
    const members: DocClient[] = [];
    const refusalCodes: Record<string, number> = {};
    let shared: SharedState | undefined;
    for (let e = 0; e < editorsWanted; e += 1) {
      try {
        const joined = await joinDoc(api, joinOptions(opts), sessions[e % sessions.length], assetId, shared, eventsFor(counters));
        shared = joined.shared;
        members.push(joined.client);
      } catch (err) {
        const detail = err instanceof Refused ? err.detail : "join_error";
        refusalCodes[detail] = (refusalCodes[detail] ?? 0) + 1;
      }
    }
    const editors = members.filter((m) => m.role === "editor");
    const startedAt = performance.now();
    const deadline = startedAt + timeoutMs;
    let edits = 0;
    let stoppedBy = "target";
    const paragraph = SENTENCES.join(" ");
    while (members.length > 0 && docText(members[0].doc).length < targetBytes) {
      if (performance.now() > deadline) {
        stoppedBy = "timeout";
        break;
      }
      const editor = editors[edits % Math.max(1, editors.length)] ?? members[0];
      const text = `${paragraph} (part ${edits + 1})`;
      editor.sendEdit(
        () => appendWords(editor.doc, text),
        (update) => counters.pendingPeer.set(hashOf(update), performance.now()),
      );
      edits += 1;
      if (!(await editor.waitDrained(15_000))) {
        stoppedBy = "ack_timeout";
        break;
      }
    }
    counters.running = false;
    const textBytes = members.length > 0 ? docText(members[0].doc).length : 0;
    for (const m of members) m.close();
    return {
      command: "grow",
      assetId,
      editorsJoined: members.length,
      refusalCodes,
      edits,
      textBytes,
      targetBytes,
      stoppedBy,
      ack: latencyStats(counters.ackSamples),
      peer: latencyStats(counters.peerSamples),
      byCloseCode: counters.byCloseCode,
      durationMs: Math.round(performance.now() - startedAt),
    };
  });
}

// ---- revoke: watch victim sockets close with 4403 while survivors stay and can edit

async function collectCloses(victims: DocClient[], t0: number, timeoutMs: number): Promise<{ code: number; ms: number }[]> {
  const results = await Promise.all(
    victims.map(async (client) => {
      const outcome = await Promise.race([client.closed, Bun.sleep(timeoutMs).then(() => null)]);
      return outcome === null ? { code: -1, ms: -1 } : { code: outcome.code, ms: Math.round(outcome.at - t0) };
    }),
  );
  return results;
}

async function commandRevoke(opts: Opts): Promise<Record<string, unknown>> {
  const ids = readIds(opts);
  const docCount = Math.min(Math.round(num(opts, "docs", ids.assetIds.length)), ids.assetIds.length);
  const timeoutMs = num(opts, "timeout", 30) * 1000;
  const groupMode = opts.values.group === "true";
  const victimIndex = Math.round(num(opts, "victim-index", 1));

  return withSessions(opts, async (api, sessions) => {
    const owner = sessions[0];
    const assetIds = ids.assetIds.slice(0, docCount);
    const victims: DocClient[] = [];
    const survivors: DocClient[] = [];
    const refusalCodes: Record<string, number> = {};
    let sharedByDoc = assetIds.map(() => undefined) as (SharedState | undefined)[];
    const joinOne = async (session: Session, docIndex: number, bucket: DocClient[]): Promise<void> => {
      try {
        const joined = await joinDoc(api, joinOptions(opts), session, assetIds[docIndex], sharedByDoc[docIndex], quietEvents());
        sharedByDoc[docIndex] = joined.shared;
        bucket.push(joined.client);
      } catch (err) {
        const detail = err instanceof Refused ? err.detail : "join_error";
        refusalCodes[detail] = (refusalCodes[detail] ?? 0) + 1;
      }
    };

    let deleteWindowMs = 0;
    if (groupMode) {
      const handle = `load-${crypto.randomUUID().replaceAll("-", "").slice(-12)}`;
      const group = await api.call(owner, "POST", "/v1/user-groups", {
        handle,
        name: "Fieldwork contributors",
        memberIds: sessions.slice(1).map((s) => s.userId),
      });
      if (group.status !== 201) throw new Error(`create group answered ${group.status}`);
      const groupId = (group.json as { id: string }).id;
      log(`group created: ${groupId}`);
      const grantIds: string[] = [];
      for (const assetId of assetIds) {
        const grant = await api.call(owner, "POST", `/v1/workspace/assets/${assetId}/grants`, { groupId, role: "editor" });
        if (grant.status !== 201) throw new Error(`grant group answered ${grant.status}`);
        grantIds.push((grant.json as { id: string }).id);
      }
      for (let i = 1; i < sessions.length; i += 1) await joinOne(sessions[i], (i - 1) % docCount, victims);
      for (let d = 0; d < docCount; d += 1) await joinOne(owner, d, survivors);
      log(`group revoke: victims=${victims.length} survivors=${survivors.length}`);
      const t0 = performance.now();
      for (let d = 0; d < docCount; d += 1) {
        const res = await api.call(owner, "DELETE", `/v1/workspace/assets/${assetIds[d]}/grants/${grantIds[d]}`);
        if (res.status !== 204) log(`delete grant on document ${d + 1} answered ${res.status}`);
      }
      deleteWindowMs = Math.round(performance.now() - t0);
      const closes = await collectCloses(victims, t0, timeoutMs);
      const groupGone = await api.call(owner, "DELETE", `/v1/user-groups/${groupId}`);
      return { ...(await revokeSummary(opts, closes, survivors, refusalCodes, deleteWindowMs)), groupDeleteStatus: groupGone.status };
    }

    const victim = sessions[victimIndex];
    if (!victim || victimIndex === 0) throw new Error("--victim-index must name an account other than the owner (index 0)");
    for (let d = 0; d < docCount; d += 1) await joinOne(victim, d, victims);
    for (let d = 0; d < docCount; d += 1) await joinOne(owner, d, survivors);
    log(`space revoke: victims=${victims.length} survivors=${survivors.length}`);
    const t0 = performance.now();
    const removed = await api.call(owner, "DELETE", `/v1/workspace/spaces/${ids.spaceId}/members/${victim.userId}`);
    if (removed.status !== 204) throw new Error(`remove space member answered ${removed.status}`);
    deleteWindowMs = Math.round(performance.now() - t0);
    const closes = await collectCloses(victims, t0, timeoutMs);
    return revokeSummary(opts, closes, survivors, refusalCodes, deleteWindowMs);
  });
}

async function revokeSummary(
  opts: Opts,
  closes: { code: number; ms: number }[],
  survivors: DocClient[],
  refusalCodes: Record<string, number>,
  deleteWindowMs: number,
): Promise<Record<string, unknown>> {
  // A negative time is a socket that closed before the revocation, so it proves nothing.
  const closed4403 = closes.filter((c) => c.code === 4403 && c.ms >= 0);
  const times = closed4403.map((c) => c.ms).sort((a, b) => a - b);
  const survivorsStillOpen = survivors.filter((s) => s.isOpen()).length;
  let survivorAckOk = false;
  const probe = survivors.find((s) => s.isOpen() && s.role === "editor");
  if (probe) {
    probe.sendEdit(() => appendWords(probe.doc, "Still editing after the revocation."));
    survivorAckOk = await probe.waitDrained(5000);
  }
  for (const s of survivors) s.close();
  return {
    command: "revoke",
    mode: opts.values.group === "true" ? "group_grants_deleted" : "space_member_removed",
    victims: closes.length,
    closed4403: closed4403.length,
    otherCodes: closes.filter((c) => !closed4403.includes(c)).map((c) => c.code),
    firstCloseMs: times.length > 0 ? times[0] : -1,
    lastCloseMs: times.length > 0 ? times[times.length - 1] : -1,
    deleteWindowMs,
    refusalCodes,
    survivors: survivors.length,
    survivorsStillOpen,
    survivorAckOk,
  };
}

// ---- cleanup: trash then permanently delete each recorded document by id; never Empty Trash

async function commandCleanup(opts: Opts): Promise<Record<string, unknown>> {
  const ids = readIds(opts);
  return withSessions(opts, async (api, sessions) => {
    const owner = sessions[0];
    let trashed = 0;
    let purged = 0;
    let failed = 0;
    for (const assetId of ids.assetIds) {
      const trash = await api.call(owner, "POST", `/v1/workspace/assets/${assetId}/trash`);
      if (trash.status === 200 || trash.status === 409) trashed += 1;
      const purge = await api.call(owner, "DELETE", `/v1/workspace/assets/${assetId}`);
      if (purge.status === 204) purged += 1;
      else failed += 1;
    }
    // No DELETE route exists for a Space (GET/PATCH only), so an emptied Space remains.
    return { command: "cleanup", recorded: ids.assetIds.length, trashed, purged, failed, spaceRemoved: false, spaceId: ids.spaceId };
  });
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.values.help === "true" || !opts.command || opts.command === "help") {
    console.log(USAGE);
    process.exit(opts.values.help === "true" || opts.command ? 0 : 2);
  }
  const commands: Record<string, (o: Opts) => Promise<Record<string, unknown>>> = {
    setup: commandSetup,
    step: commandStep,
    grow: commandGrow,
    revoke: commandRevoke,
    cleanup: commandCleanup,
  };
  const run = commands[opts.command];
  if (!run) {
    console.error(`# unknown command '${opts.command}'`);
    console.log(USAGE);
    process.exit(2);
  }
  try {
    console.log(JSON.stringify(await run(opts)));
  } catch (err) {
    console.error(`# error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
