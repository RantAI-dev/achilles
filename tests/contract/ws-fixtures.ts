// Helpers for the W1-6 realtime suite and the chat suites. Raw upgrade requests go straight to the
// server named by CONTRACT_BASE_URL. A Socket opens through a target's `openSocket` (W1-9), so the chat
// suites also run against the demo transport's in-process socket; without a target it is the server's.
import { expect } from "bun:test";

import { WEB_ORIGIN } from "./fixtures.ts";
import { type ContractTarget, type OpenSocket, openServerSocket } from "./harness.ts";
import { api, json, type Person } from "./org-fixtures.ts";

export type Frame = Record<string, unknown> & { type: string };

export interface Closed {
  code: number;
  reason: string;
}

function base(): URL {
  const raw = process.env.CONTRACT_BASE_URL;
  if (!raw) throw new Error("CONTRACT_BASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  return new URL(raw);
}

export function wsUrl(pathAndQuery = "/v1/ws"): string {
  const url = new URL(pathAndQuery, base());
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/** Issues a ticket for `who` from `origin` and returns the ticket string. */
export async function ticketFor(target: ContractTarget, who: Person, origin = WEB_ORIGIN): Promise<string> {
  const res = await target.fetch("/v1/ws-ticket", {
    method: "POST",
    headers: { origin, cookie: `achilles_session=${who.cookie}` },
  });
  const body = await json<{ ticket: string }>(res, 201);
  return body.ticket;
}

/** One WebSocket client that records every frame and the close. */
export class Socket {
  readonly ws: WebSocket;
  readonly frames: Frame[] = [];
  readonly opened: Promise<void>;
  readonly closed: Promise<Closed>;
  private waiters: (() => void)[] = [];

  constructor(origin: string | null = WEB_ORIGIN, pathAndQuery = "/v1/ws", open: OpenSocket = openServerSocket) {
    const headers: Record<string, string> = {};
    if (origin !== null) headers.origin = origin;
    this.ws = open(wsUrl(pathAndQuery), headers);
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", () => reject(new Error("socket failed to open")), { once: true });
    });
    this.closed = new Promise((resolve) => {
      this.ws.addEventListener("close", (event) => {
        resolve({ code: event.code, reason: event.reason });
        this.wake();
      });
    });
    this.ws.addEventListener("message", (event) => {
      expect(typeof event.data).toBe("string");
      this.frames.push(JSON.parse(event.data as string) as Frame);
      this.wake();
    });
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }

  send(frame: unknown): void {
    this.ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  /** Removes and returns the first recorded frame matching `match`, waiting up to `timeoutMs`. */
  async next(match: (frame: Frame) => boolean = () => true, timeoutMs = 3000): Promise<Frame> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.frames.findIndex(match);
      if (index >= 0) return this.frames.splice(index, 1)[0];
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no matching frame within ${timeoutMs} ms; got ${JSON.stringify(this.frames)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** Resolves with the close, or throws when the socket is still open after `timeoutMs`. */
  async closedWithin(timeoutMs = 3000): Promise<Closed> {
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`socket still open after ${timeoutMs} ms`)), timeoutMs),
    );
    return Promise.race([this.closed, timeout]);
  }

  close(): void {
    this.ws.close(1000);
  }
}

/** Opens a socket from `origin`, sends the auth frame with `ticket`, and returns it unread. */
export async function openWith(ticket: string, origin = WEB_ORIGIN, open: OpenSocket = openServerSocket): Promise<Socket> {
  const socket = new Socket(origin, "/v1/ws", open);
  await socket.opened;
  socket.send({ type: "auth", ticket });
  return socket;
}

/** A socket authenticated as `who`, with its `ready` frame already consumed. */
export async function connect(target: ContractTarget, who: Person, origin = WEB_ORIGIN): Promise<Socket> {
  // chat-realtime builds its own server target literal without `openSocket`.
  const socket = await openWith(await ticketFor(target, who, origin), origin, target.openSocket ?? openServerSocket);
  const ready = await socket.next((frame) => frame.type === "ready");
  expect(ready).toEqual({ type: "ready", userId: who.userId, orgId: who.orgId });
  return socket;
}

/** Expects one `error` frame with `code` followed by a close with `closeCode`. */
export async function expectErrorClose(socket: Socket, code: string, closeCode: number, timeoutMs = 3000): Promise<void> {
  const frame = await socket.next((f) => f.type === "error", timeoutMs);
  expect(Object.keys(frame).sort()).toEqual(["error", "type"]);
  const error = frame.error as Record<string, unknown>;
  expect(Object.keys(error).sort()).toEqual(["code", "message", "requestId"]);
  expect(error.code).toBe(code);
  expect(typeof error.requestId).toBe("string");
  expect((error.requestId as string).length).toBeGreaterThan(0);
  const closed = await socket.closedWithin(timeoutMs);
  expect(closed.code).toBe(closeCode);
}

export interface RawResponse {
  status: number;
  headers: Headers;
  body: string;
}

/**
 * Sends one HTTP/1.1 upgrade request over a raw TCP socket and reads the response, so the test sees
 * the status and body of a refused upgrade (a WebSocket client only reports a failed open).
 * `origins` lists Origin header values; each becomes its own header line.
 */
export async function rawUpgrade(opts: { pathAndQuery?: string; origins?: string[]; upgrade?: boolean } = {}): Promise<RawResponse> {
  const url = base();
  const lines = [`GET ${opts.pathAndQuery ?? "/v1/ws"} HTTP/1.1`, `Host: ${url.host}`];
  if (opts.upgrade ?? true) {
    lines.push("Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==");
  } else {
    lines.push("Connection: close");
  }
  for (const origin of opts.origins ?? []) lines.push(`Origin: ${origin}`);
  const request = `${lines.join("\r\n")}\r\n\r\n`;

  const chunks: Uint8Array[] = [];
  const done = Promise.withResolvers<void>();
  const socket = await Bun.connect({
    hostname: url.hostname,
    port: Number(url.port),
    socket: {
      data(_s, data) {
        chunks.push(new Uint8Array(data));
        const text = Buffer.concat(chunks).toString("utf8");
        const end = text.indexOf("\r\n\r\n");
        if (end < 0) return;
        const length = /\r\ncontent-length:\s*(\d+)/i.exec(text.slice(0, end));
        if (text.startsWith("HTTP/1.1 101") || (length && Buffer.byteLength(text.slice(end + 4)) >= Number(length[1]))) {
          done.resolve();
        }
      },
      close() {
        done.resolve();
      },
      error(_s, err) {
        done.reject(err);
      },
    },
  });
  socket.write(request);
  const timer = setTimeout(() => done.reject(new Error("no upgrade response within 3 s")), 3000);
  try {
    await done.promise;
  } finally {
    clearTimeout(timer);
    socket.end();
  }
  const text = Buffer.concat(chunks).toString("utf8");
  const end = text.indexOf("\r\n\r\n");
  const [statusLine, ...headerLines] = text.slice(0, end).split("\r\n");
  const headers = new Headers();
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return { status: Number(statusLine.split(" ")[1]), headers, body: text.slice(end + 4) };
}

/** A Response built from a raw one, for expectErrorEnvelope. */
export function asResponse(raw: RawResponse): Response {
  return new Response(raw.body, { status: raw.status, headers: raw.headers });
}

/** Signs `who` out through the API. */
export async function logout(target: ContractTarget, who: Person): Promise<void> {
  const res = await api(target, "POST", "/v1/auth/logout", { cookie: who.cookie });
  expect(res.status).toBe(204);
}
