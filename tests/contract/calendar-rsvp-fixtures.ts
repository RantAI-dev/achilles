// Shared helpers for the RSVP, reminder and conference contract files (docs/calendar-meetings.md
// "Calendar"). Written by the lead before the build; do not edit to make tests pass.
import { expect } from "bun:test";

import type { ContractTarget } from "./harness.ts";
import { api, json, type Person, signIn } from "./org-fixtures.ts";
import { startServer } from "./seed-fixtures.ts";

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

export interface SpawnedServer {
  target: ContractTarget;
  stop(): Promise<void>;
}

/**
 * A second server on the contract database with its own environment (no media plane unless `extraEnv`
 * names LiveKit). It shares PostgreSQL with the main target, so people made through the main target's
 * fixtures can sign in here. startServer returns only once the process proves it owns its port, so a
 * taken `port` fails here instead of the tests talking to whatever answers on it.
 */
export async function spawnServer(
  main: ContractTarget,
  extraEnv: Record<string, string> = {},
  opts: { port?: number } = {},
): Promise<SpawnedServer> {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error("TEST_DATABASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  const server = await startServer(databaseUrl, {
    port: opts.port,
    env: { ACHILLES_TRUSTED_PROXIES: "127.0.0.1/32,::1/128", ...extraEnv },
  });
  const target: ContractTarget = {
    ...main,
    name: "server",
    fetch: (path, init) => fetch(`${server.base}${path}`, init),
  };
  return { target, stop: async () => server.stop() };
}

/** `who` signed in on `server` (the person already exists in the shared database). */
export async function signInOn(server: SpawnedServer, who: Person): Promise<Person> {
  return { ...who, cookie: await signIn(server.target, who.email) };
}
