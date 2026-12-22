// Client transport for scripts/crdt-load.ts: login, tickets, state, and one document socket,
// following docs/realtime.md "Document socket" and tests/contract/crdt-fixtures.ts. Credential
// values are read only inside Api.login and never logged, returned, or printed.
import { readFileSync } from "node:fs";

import * as Y from "../apps/web/node_modules/yjs";

export const TAG = { HELLO: 0x01, SYNC: 0x02, UPDATE: 0x03, ACK: 0x04, AWARENESS: 0x05, ERROR: 0x06 } as const;
const ROOT = "default";
const COOKIE = "achilles_session";

export function log(...parts: unknown[]): void {
  console.error("#", ...parts);
}

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function encodeVaruint(value: number): Uint8Array<ArrayBuffer> {
  const out: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    out.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  out.push(rest);
  return Uint8Array.from(out);
}

function readVaruint(bytes: Uint8Array, at: number): { value: number; next: number } {
  let value = 0;
  let scale = 1;
  let i = at;
  for (;;) {
    if (i >= bytes.length) throw new Error("truncated varuint");
    const byte = bytes[i];
    i += 1;
    value += (byte & 0x7f) * scale;
    scale *= 0x80;
    if ((byte & 0x80) === 0) return { value, next: i };
  }
}

export function hashOf(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

export interface SyncFrame {
  generation: number;
  role: string;
  diff: Uint8Array;
}

export function decodeSync(body: Uint8Array): SyncFrame {
  const generation = readVaruint(body, 0);
  const roleByte = body[generation.next];
  const length = readVaruint(body, generation.next + 1);
  const start = length.next;
  const role = ["viewer", "commenter", "editor"][roleByte] ?? `unknown:${roleByte}`;
  return { generation: generation.value, role, diff: body.slice(start + length.value) };
}

export function decodeTaggedUpdate(body: Uint8Array): Uint8Array {
  return body.slice(readVaruint(body, 0).next);
}

export function latencyStats(samples: number[]): { n: number; p50: number; p95: number; p99: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number): number =>
    sorted.length === 0 ? 0 : Math.round(sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1))] * 100) / 100;
  return { n: sorted.length, p50: at(50), p95: at(95), p99: at(99) };
}

export function freshIp(): string {
  return `10.${1 + Math.floor(Math.random() * 200)}.${1 + Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
}

export interface AccountFile {
  emailFile: string;
  passwordFile: string;
}

export interface Session {
  index: number;
  cookie: string;
  userId: string;
  orgId: string;
}

export class Api {
  constructor(
    readonly base: string,
    readonly origin: string,
    readonly insecure: boolean,
    readonly useFreshIp: boolean,
  ) {}

  async raw(path: string, init: RequestInit): Promise<Response> {
    const request = this.insecure ? ({ ...init, tls: { rejectUnauthorized: false } } as RequestInit) : init;
    return fetch(new URL(path, this.base), request);
  }

  private headers(session?: Session): Record<string, string> {
    const headers: Record<string, string> = { origin: this.origin };
    if (session) headers.cookie = `${COOKIE}=${session.cookie}`;
    if (this.useFreshIp) headers["x-forwarded-for"] = freshIp();
    return headers;
  }

  /** Logs in once from the credential files; the values never leave this function except as the session cookie. */
  async login(index: number, file: AccountFile): Promise<Session> {
    const email = readFileSync(file.emailFile, "utf8").trim();
    const password = readFileSync(file.passwordFile, "utf8").trim();
    const headers = { ...this.headers(), "content-type": "application/json" };
    const res = await this.raw("/v1/auth/login", { method: "POST", headers, body: JSON.stringify({ email, password }) });
    if (res.status !== 200) throw new Error(`login for account ${index} answered ${res.status}`);
    const cookieLine = res.headers.getSetCookie().find((line) => line.startsWith(`${COOKIE}=`));
    if (!cookieLine) throw new Error(`login for account ${index} returned no session cookie`);
    const me = (await res.json()) as { user: { id: string }; organization: { id: string } };
    return { index, cookie: cookieLine.split(";")[0].slice(COOKIE.length + 1), userId: me.user.id, orgId: me.organization.id };
  }

  async call(session: Session, method: string, path: string, body?: unknown): Promise<{ status: number; json: never }> {
    const headers = this.headers(session);
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await this.raw(path, init);
    const text = res.status === 204 ? "" : await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : null) as never };
  }

  async logout(session: Session): Promise<void> {
    try {
      await this.call(session, "POST", "/v1/auth/logout");
    } catch {
      // The session may already be gone; leaving no session behind is best-effort at exit.
    }
  }

  async ready(): Promise<boolean> {
    try {
      return (await this.raw("/ready", { method: "GET" })).ok;
    } catch {
      return false;
    }
  }
}

// ---- one document socket

export interface SharedState {
  generation: number;
  update: Uint8Array<ArrayBuffer>;
}

export interface JoinOptions {
  insecure: boolean;
  freshIp: boolean;
}

export interface DocEvents {
  onAckLatency(ms: number): void;
  onPeerArrival(hash: string): void;
  /** `joined` is true only after SYNC: a socket refused before SYNC never opened. */
  onClose(code: number, joined: boolean): void;
}

export class Refused extends Error {
  constructor(readonly detail: string) {
    super(detail);
  }
}

export class DocClient {
  readonly doc = new Y.Doc();
  generation = 0;
  role = "";
  closeCode = -1;
  closedAt = 0;
  lastRemoteAt = 0;
  errorCode = "";
  joined = false;
  inflight = 0;
  private ackQueue: number[] = [];
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private syncResolve: ((sync: SyncFrame) => void) | undefined;
  readonly closed: Promise<{ code: number; at: number }>;

  constructor(
    readonly ws: WebSocket,
    private readonly events: DocEvents,
  ) {
    this.ws.binaryType = "arraybuffer";
    this.closed = new Promise((resolve) => {
      this.ws.addEventListener("close", (event) => {
        this.closeCode = event.code;
        this.closedAt = performance.now();
        if (this.heartbeat) clearInterval(this.heartbeat);
        events.onClose(event.code, this.joined);
        resolve({ code: event.code, at: this.closedAt });
      });
    });
    this.ws.addEventListener("error", () => {
      // A following close carries the code; an upgrade refusal may only show as an error.
      this.errorCode ||= "connect_error";
    });
    this.ws.addEventListener("message", (event) => this.onFrame(event));
  }

  private onFrame(event: MessageEvent): void {
    if (typeof event.data === "string" || !(event.data instanceof ArrayBuffer)) return;
    const bytes = new Uint8Array(event.data);
    const now = performance.now();
    const body = bytes.slice(1);
    if (bytes[0] === TAG.SYNC) {
      this.joined = true;
      this.syncResolve?.(decodeSync(body));
      this.syncResolve = undefined;
    } else if (bytes[0] === TAG.ACK) {
      this.inflight = Math.max(0, this.inflight - 1);
      const sentAt = this.ackQueue.shift();
      if (sentAt !== undefined) this.events.onAckLatency(now - sentAt);
    } else if (bytes[0] === TAG.UPDATE) {
      const update = decodeTaggedUpdate(body);
      this.events.onPeerArrival(hashOf(update));
      Y.applyUpdate(this.doc, update, "remote");
      this.lastRemoteAt = now;
    } else if (bytes[0] === TAG.ERROR) {
      try {
        this.errorCode = (JSON.parse(new TextDecoder().decode(body)) as { code?: string }).code ?? this.errorCode;
      } catch {
        this.errorCode ||= "error_frame";
      }
    }
  }

  awaitSync(timeoutMs: number): Promise<SyncFrame> {
    const synced = new Promise<SyncFrame>((resolve) => {
      this.syncResolve = resolve;
    });
    const timedOut = Bun.sleep(timeoutMs).then(() => {
      throw new Refused(`no SYNC within ${timeoutMs} ms (close ${this.closeCode}, error ${this.errorCode || "none"})`);
    });
    const closedEarly = this.closed.then((c) => {
      throw new Refused(`closed ${c.code} before SYNC${this.errorCode ? ` (${this.errorCode})` : ""}`);
    });
    return Promise.race([synced, timedOut, closedEarly]);
  }

  /** Sends one UPDATE built from `edit`, queues its ACK sample, and reports the update bytes. */
  sendEdit(edit: () => void, onSent?: (update: Uint8Array) => void): void {
    const before = Y.encodeStateVector(this.doc);
    this.doc.transact(edit);
    const update = Y.encodeStateAsUpdate(this.doc, before);
    this.ackQueue.push(performance.now());
    this.inflight += 1;
    onSent?.(update);
    this.ws.send(concat(Uint8Array.of(TAG.UPDATE), encodeVaruint(this.generation), update));
  }

  async waitDrained(timeoutMs: number): Promise<boolean> {
    const deadline = performance.now() + timeoutMs;
    while (this.inflight > 0 && performance.now() < deadline) await Bun.sleep(5);
    return this.inflight === 0;
  }

  isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN && this.closeCode < 0;
  }

  close(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    try {
      this.ws.close(1000);
    } catch {
      // Already closed.
    }
  }

  startHeartbeat(): void {
    // An editor that only receives still owes the server a frame inside its idle timeout.
    this.heartbeat = setInterval(() => {
      if (this.isOpen()) this.ws.send(concat(Uint8Array.of(TAG.AWARENESS)));
    }, 20_000);
  }
}

export function appendWords(doc: Y.Doc, text: string): void {
  const fragment = doc.getXmlFragment(ROOT);
  const paragraph = new Y.XmlElement("paragraph");
  fragment.insert(fragment.length, [paragraph]);
  const run = new Y.XmlText();
  paragraph.insert(0, [run]);
  run.insert(0, text);
}

export function docText(doc: Y.Doc): string {
  return doc.getXmlFragment(ROOT).toString();
}

/** Joins `session` to `assetId` in the documented order; throws Refused with the refusal detail. */
export async function joinDoc(
  api: Api,
  join: JoinOptions,
  session: Session,
  assetId: string,
  shared: SharedState | undefined,
  events: DocEvents,
): Promise<{ client: DocClient; shared: SharedState }> {
  const ticketRes = await api.call(session, "POST", `/v1/crdt/${assetId}/ws-ticket`);
  if (ticketRes.status !== 201) throw new Refused(`ticket:${ticketRes.status}`);
  const ticket = (ticketRes.json as { ticket: string }).ticket;

  let state = shared;
  if (!state) {
    const headers: Record<string, string> = { origin: api.origin, cookie: `${COOKIE}=${session.cookie}` };
    if (join.freshIp) headers["x-forwarded-for"] = freshIp();
    const res = await api.raw(`/v1/crdt/${assetId}/state`, { method: "GET", headers });
    if (res.status !== 200) throw new Refused(`state:${res.status}`);
    state = { generation: Number(res.headers.get("achilles-crdt-generation")), update: new Uint8Array(await res.arrayBuffer()) };
  }

  const wsUrl = new URL(`/v1/crdt/${assetId}/ws`, api.base);
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
  const headers: Record<string, string> = { origin: api.origin };
  if (join.freshIp) headers["x-forwarded-for"] = freshIp();
  const wsOpts: Record<string, unknown> = { headers };
  if (join.insecure) wsOpts.tls = { rejectUnauthorized: false };
  const ws = new WebSocket(wsUrl.toString(), wsOpts as unknown as string[]);
  const client = new DocClient(ws, events);
  Y.applyUpdate(client.doc, state.update);
  try {
    const opened = new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Refused("connect_error")), { once: true });
    });
    await Promise.race([
      opened,
      Bun.sleep(10_000).then(() => {
        throw new Refused("connect_timeout");
      }),
    ]);
    ws.send(JSON.stringify({ type: "auth", ticket }));
    ws.send(concat(Uint8Array.of(TAG.HELLO), encodeVaruint(state.generation), Y.encodeStateVector(client.doc)));
    const sync = await client.awaitSync(10_000);
    Y.applyUpdate(client.doc, sync.diff, "remote");
    client.generation = sync.generation;
    client.role = sync.role;
    client.startHeartbeat();
    return { client, shared: state };
  } catch (err) {
    // An abandoned socket keeps one of the person's slots until the idle timeout.
    client.close();
    throw err;
  }
}

export const SENTENCES = [
  "We agreed to keep the launch checklist short enough for the whole team to read in one sitting.",
  "Customer calls this week point at onboarding as the slowest part of the first day.",
  "The budget review moved to Thursday, so the draft numbers need one more pass before then.",
  "Support has a shortlist of replies for the questions that keep coming back.",
  "Hiring for the operations role starts once the headcount plan is signed off.",
  "The workshop notes are folded into the roadmap draft for next quarter.",
  "Two partners asked for the same integration, which changes the order of the backlog.",
  "Measurements from the pilot agree with what the interviews said last month.",
];
