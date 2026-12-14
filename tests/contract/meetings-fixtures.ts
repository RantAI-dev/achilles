// Helpers shared by the meetings suites. scripts/contract.sh starts the server with
// ACHILLES_MEDIA_PLANE=noop and the LiveKit key and secret below, so the server signs tokens and
// verifies webhooks with them.
import { expect } from "bun:test";
import { createHash, createHmac } from "node:crypto";

import type { ContractTarget } from "./harness.ts";
import { api, json, type Person } from "./org-fixtures.ts";

export const LIVEKIT_KEY = "contract-livekit-key";
export const LIVEKIT_SECRET = "contract-livekit-secret-0123456789abcdef";
export const WEBHOOK_PATH = "/internal/webhooks/livekit";

export interface Participant { participantId: string; userId: string; role: string; admissionState: string; isConnected: boolean }
export interface MeetingDetail {
  id: string; kind: string; status: string; title: string; hostId: string; endReason: string | null;
  scheduleState?: string | null; expiresAt?: string | null;
  isLocked: boolean; isLobbyEnabled: boolean; isChatEnabled: boolean; participants: Participant[];
}
export interface Join { token: string; serverUrl: string; roomName: string; identity: string; expiresAt: string }

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString("base64url");

/** A LiveKit-style webhook JWT: HS256, `iss` the key, `sha256` the base64 SHA-256 of `body`. */
export function webhookToken(body: string, opts: { secret?: string; iss?: string; exp?: number; nbf?: number; alg?: string; sha?: string } = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: opts.alg ?? "HS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: opts.iss ?? LIVEKIT_KEY,
    nbf: opts.nbf ?? now,
    exp: opts.exp ?? now + 300,
    sha256: opts.sha ?? createHash("sha256").update(body).digest("base64"),
  }));
  const sig = createHmac("sha256", opts.secret ?? LIVEKIT_SECRET).update(`${header}.${claims}`).digest("base64url");
  return `${header}.${claims}.${sig}`;
}

export function postWebhook(target: ContractTarget, body: string, token?: string, contentType = "application/webhook+json"): Promise<Response> {
  const headers: Record<string, string> = { "content-type": contentType };
  if (token !== undefined) headers.authorization = token;
  return target.fetch(WEBHOOK_PATH, { method: "POST", headers, body });
}

export function event(kind: string, roomName: string, participant?: { sid: string; identity: string }, id = `EV_${crypto.randomUUID()}`): string {
  return JSON.stringify({
    event: kind,
    id,
    createdAt: String(Math.floor(Date.now() / 1000)),
    room: { sid: "RM_contract", name: roomName },
    ...(participant ? { participant: { ...participant, state: "ACTIVE" } } : {}),
  });
}

export async function send(target: ContractTarget, body: string): Promise<void> {
  const res = await postWebhook(target, body, webhookToken(body));
  expect(res.status, await res.text()).toBe(204);
}

export async function create(target: ContractTarget, host: Person, body: Record<string, unknown>): Promise<MeetingDetail> {
  return json<MeetingDetail>(await api(target, "POST", "/v1/meetings", { cookie: host.cookie, body }), 201);
}

export async function read(target: ContractTarget, who: Person, id: string): Promise<MeetingDetail> {
  return json<MeetingDetail>(await api(target, "GET", `/v1/meetings/${id}`, { cookie: who.cookie }), 200);
}

export async function join(target: ContractTarget, who: Person, id: string): Promise<Join> {
  return json<Join>(await api(target, "POST", `/v1/meetings/${id}/join`, { cookie: who.cookie, body: {} }), 200);
}

export function participant(m: MeetingDetail, userId: string): Participant {
  const p = m.participants.find((row) => row.userId === userId);
  if (!p) throw new Error(`${userId} is not a participant`);
  return p;
}

export function connected(m: MeetingDetail, userId: string): boolean {
  return participant(m, userId).isConnected;
}
