// Shared helpers for the RSVP, reminder and conference contract files (docs/calendar-meetings.md
// "Calendar"). Written by the lead before the build; do not edit to make tests pass.
import { resolve } from "node:path";

import { expect } from "bun:test";

import { WEB_ORIGIN } from "./fixtures.ts";
import type { ContractTarget } from "./harness.ts";
import { api, json, type Person, signIn } from "./org-fixtures.ts";

export interface RsvpBody {
  eventId: string;
  instanceStart: string | null;
  userId: string;
  rsvp: "accepted" | "tentative" | "declined";
  proposedStartAt: string | null;
  proposedEndAt: string | null;
}

export const RSVP_KEYS = ["eventId", "instanceStart", "proposedEndAt", "proposedStartAt", "rsvp", "userId"];

export interface AchillesConference {
  provider: "achilles";
  meetingId: string;
  joinUrl: string;
}

export function rsvpApi(target: () => ContractTarget) {
  const rsvp = (who: Person, eventId: string, body: Record<string, unknown>) =>
    api(target(), "POST", `/v1/calendar/events/${eventId}/rsvp`, { cookie: who.cookie, body });
  const propose = (who: Person, eventId: string, body: Record<string, unknown>) =>
    api(target(), "POST", `/v1/calendar/events/${eventId}/propose-time`, { cookie: who.cookie, body });
  const addMeeting = (who: Person, eventId: string) =>
    api(target(), "POST", `/v1/calendar/events/${eventId}/conference`, { cookie: who.cookie });
  const removeMeeting = (who: Person, eventId: string) =>
    api(target(), "DELETE", `/v1/calendar/events/${eventId}/conference`, { cookie: who.cookie });

  async function answer(who: Person, eventId: string, body: Record<string, unknown>): Promise<RsvpBody> {
    const out = await json<RsvpBody>(await rsvp(who, eventId, body), 200);
    expect(Object.keys(out).sort()).toEqual(RSVP_KEYS);
    return out;
  }

  return { rsvp, propose, addMeeting, removeMeeting, answer };
}

/** Advances `orgId`'s scheduled jobs of kind `calendar.reminder` by `seconds`. */
export async function advanceReminders(target: ContractTarget, orgId: string, seconds: number): Promise<void> {
  await target.fixtures.advanceScheduledJobs({ orgId, advanceSeconds: seconds, kind: "calendar.reminder" });
}

const ROOT = resolve(import.meta.dir, "../..");
const BIN = resolve(ROOT, process.env.CARGO_TARGET_DIR ?? "target", "debug", "achilles-server");

export interface SpawnedServer {
  target: ContractTarget;
  stop(): Promise<void>;
  log(): string;
}

async function freePort(): Promise<number> {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

/**
 * A second server on the contract database with its own environment (no media plane unless `extraEnv`
 * names LiveKit). It shares PostgreSQL with the main target, so people made through the main target's
 * fixtures can sign in here.
 */
export async function spawnServer(main: ContractTarget, extraEnv: Record<string, string> = {}): Promise<SpawnedServer> {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error("TEST_DATABASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  const port = await freePort();
  const proc = Bun.spawn([BIN], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      DATABASE_URL: databaseUrl,
      ACHILLES_HOST: "127.0.0.1",
      PORT: String(port),
      ACHILLES_WEB_ORIGIN: WEB_ORIGIN,
      ACHILLES_TRUSTED_PROXIES: "127.0.0.1/32,::1/128",
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  let output = "";
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) output += decoder.decode(chunk);
  };
  void drain(proc.stdout);
  void drain(proc.stderr);
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`spawned server exited: ${output}`);
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`spawned server did not answer /health: ${output}`);
    await Bun.sleep(100);
  }
  const target: ContractTarget = {
    ...main,
    name: "server",
    fetch: (path, init) => fetch(`${base}${path}`, init),
  };
  return {
    target,
    log: () => output,
    async stop() {
      proc.kill("SIGTERM");
      await proc.exited;
    },
  };
}

/** `who` signed in on `server` (the person already exists in the shared database). */
export async function signInOn(server: SpawnedServer, who: Person): Promise<Person> {
  return { ...who, cookie: await signIn(server.target, who.email) };
}
