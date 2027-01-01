// Helpers for the W4-3 real-time document sync suites (crdt-*.contract.test.ts). A document socket
// speaks binary frames, `[u8 tag][payload]` with every integer a Yjs varuint, which the text-only Socket
// of ws-fixtures.ts cannot read, so DocSocket is its own class. Server target only. Written by the test
// worker before the build; do not edit to make the suites pass.
import { expect } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import { exec, WEB_ORIGIN } from "./fixtures.ts";
import { type ContractTarget, type OpenSocket, openServerSocket } from "./harness.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";
import { query } from "./seed-fixtures.ts";
import { type Closed, wsUrl } from "./ws-fixtures.ts";
import { type Asset, type AssetKind, oldAsset, syncOrgTuples } from "./workspace-fixtures.ts";

export const CRDT = "/v1/crdt";
export const ASSETS = "/v1/workspace/assets";
export const GROUPS = "/v1/user-groups";
/** The root fragment of a document (doc-schema.v1.json rootFragment). */
export const ROOT = "default";
export const ONE_MIB = 1024 * 1024;

/** The display name `createUser` stores for every fixture user (fixtures.ts). */
export const FIXTURE_DISPLAY_NAME = "Contract User";

export const TAG = { HELLO: 0x01, SYNC: 0x02, UPDATE: 0x03, ACK: 0x04, AWARENESS: 0x05, ERROR: 0x06 } as const;
/** The SYNC role byte, in order: 0 viewer, 1 commenter, 2 editor. */
export const ROLE_NAMES = ["viewer", "commenter", "editor"] as const;
export type GrantRole = (typeof ROLE_NAMES)[number];

// ---- Yjs varuints and frames

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A Yjs varuint: seven bits a byte, low bits first; the high bit is set on every byte but the last. */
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

/** Reads one varuint at `at`; returns its value and the offset after it. Throws on a truncated one. */
export function readVaruint(bytes: Uint8Array, at: number): { value: number; next: number } {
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

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function fromUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** `[HELLO][generation][state vector v1]`. */
export function helloFrame(generation: number, stateVector: Uint8Array): Uint8Array<ArrayBuffer> {
  return concat(Uint8Array.of(TAG.HELLO), encodeVaruint(generation), stateVector);
}

/** `[UPDATE][generation][update v1]`. */
export function updateFrame(generation: number, update: Uint8Array): Uint8Array<ArrayBuffer> {
  return concat(Uint8Array.of(TAG.UPDATE), encodeVaruint(generation), update);
}

/** `[AWARENESS][JSON object]`; null sends the empty payload that clears the client's state. */
export function awarenessFrame(state: Record<string, unknown> | null): Uint8Array<ArrayBuffer> {
  return concat(Uint8Array.of(TAG.AWARENESS), state === null ? new Uint8Array() : utf8(JSON.stringify(state)));
}

export interface SyncFrame {
  generation: number;
  role: string;
  stateVector: Uint8Array;
  diff: Uint8Array;
}

/** Decodes the body (after the tag) of a SYNC frame. An out-of-range role byte stays visible as `unknown:<n>`. */
export function decodeSync(body: Uint8Array): SyncFrame {
  const generation = readVaruint(body, 0);
  const roleByte = body[generation.next];
  const length = readVaruint(body, generation.next + 1);
  const start = length.next;
  const end = start + length.value;
  return {
    generation: generation.value,
    role: ROLE_NAMES[roleByte] ?? `unknown:${roleByte}`,
    stateVector: body.slice(start, end),
    diff: body.slice(end),
  };
}

/** Decodes the body of an UPDATE frame (the relay to the other members). */
export function decodeUpdateFrame(body: Uint8Array): { generation: number; update: Uint8Array } {
  const generation = readVaruint(body, 0);
  return { generation: generation.value, update: body.slice(generation.next) };
}

/** Decodes the body of an ACK frame: `[generation][seq]`. */
export function decodeAck(body: Uint8Array): { generation: number; seq: number } {
  const generation = readVaruint(body, 0);
  const seq = readVaruint(body, generation.next);
  return { generation: generation.value, seq: seq.value };
}

export interface AwarenessMessage {
  connId: unknown;
  userId: string;
  displayName: string;
  role: string;
  state: Record<string, unknown> | null;
}

/** Decodes the body of an AWARENESS frame the server sends: the identity from the session, and the client's state. */
export function decodeAwareness(body: Uint8Array): AwarenessMessage {
  return JSON.parse(fromUtf8(body)) as AwarenessMessage;
}

// ---- The document socket

export interface DocFrame {
  tag: number;
  body: Uint8Array;
}

/**
 * One document socket. It keeps every binary frame in arrival order (`history`, never consumed, so a
 * test can prove a frame did not arrive) and a queue of the frames `next` has not taken yet.
 */
export class DocSocket {
  readonly ws: WebSocket;
  readonly history: DocFrame[] = [];
  /** Text frames received. After auth the server sends none. */
  readonly texts: string[] = [];
  readonly opened: Promise<void>;
  readonly closed: Promise<Closed>;
  /** `history.length` when the socket closed: the frame before the close is `history[closedAfter - 1]`. */
  closedAfter = -1;
  private unread: DocFrame[] = [];
  private waiters: (() => void)[] = [];

  constructor(pathAndQuery: string, origin: string | null = WEB_ORIGIN, open: OpenSocket = openServerSocket) {
    const headers: Record<string, string> = {};
    if (origin !== null) headers.origin = origin;
    this.ws = open(wsUrl(pathAndQuery), headers);
    this.ws.binaryType = "arraybuffer";
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", () => reject(new Error("socket failed to open")), { once: true });
    });
    this.closed = new Promise((resolve) => {
      this.ws.addEventListener("close", (event) => {
        this.closedAfter = this.history.length;
        resolve({ code: event.code, reason: event.reason });
        this.wake();
      });
    });
    this.ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        this.texts.push(event.data);
        return;
      }
      const bytes = new Uint8Array(event.data as ArrayBuffer);
      const frame = { tag: bytes[0], body: bytes.slice(1) };
      this.history.push(frame);
      this.unread.push(frame);
      this.wake();
    });
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }

  /** The text auth frame, the first frame of every socket. */
  auth(ticket: string): void {
    this.ws.send(JSON.stringify({ type: "auth", ticket }));
  }

  send(bytes: Uint8Array<ArrayBuffer> | string): void {
    this.ws.send(bytes);
  }

  hello(generation: number, stateVector: Uint8Array): void {
    this.send(helloFrame(generation, stateVector));
  }

  update(generation: number, update: Uint8Array): void {
    this.send(updateFrame(generation, update));
  }

  awareness(state: Record<string, unknown> | null): void {
    this.send(awarenessFrame(state));
  }

  /** Removes and returns the oldest unread frame with `tag`, waiting up to `timeoutMs`. */
  async next(tag: number, timeoutMs = 3000): Promise<DocFrame> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.unread.findIndex((frame) => frame.tag === tag);
      if (index >= 0) return this.unread.splice(index, 1)[0];
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new Error(`no frame with tag ${tag} within ${timeoutMs} ms; tags received: ${this.history.map((f) => f.tag).join(",")}`);
      }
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

  /**
   * Expects the close to carry `code`. Before every 44xx close the server sends an ERROR frame whose
   * JSON body is `{"code"}`; its value is not fixed by the contract, so only its shape is checked.
   */
  async expectClose(code: number, timeoutMs = 3000): Promise<void> {
    const closed = await this.closedWithin(timeoutMs);
    expect(closed.code).toBe(code);
    if (code < 4400 || code >= 4500) return;
    const last = this.history[this.closedAfter - 1];
    if (last?.tag !== TAG.ERROR) throw new Error(`close ${code} was not preceded by an ERROR frame`);
    const body = JSON.parse(fromUtf8(last.body)) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["code"]);
    expect(typeof body.code).toBe("string");
  }

  close(): void {
    this.ws.close(1000);
  }
}

/** The next AWARENESS message that `match` accepts; other awareness messages are skipped. */
export async function nextAwareness(
  socket: DocSocket,
  match: (message: AwarenessMessage) => boolean = () => true,
): Promise<AwarenessMessage> {
  for (;;) {
    const message = decodeAwareness((await socket.next(TAG.AWARENESS)).body);
    if (match(message)) return message;
  }
}

// ---- HTTP: tickets, state, assets, grants

/** Reads the asset's whole state as `who`; the generation comes from the `Achilles-Crdt-Generation` header. */
export async function fetchState(target: ContractTarget, who: Person, assetId: string): Promise<{ generation: number; update: Uint8Array }> {
  const res = await api(target, "GET", `${CRDT}/${assetId}/state`, { cookie: who.cookie });
  expect(res.status).toBe(200);
  return { generation: Number(res.headers.get("achilles-crdt-generation")), update: new Uint8Array(await res.arrayBuffer()) };
}

/** A document ticket for `who`, from the document ticket route. */
export async function docTicket(target: ContractTarget, who: Person, assetId: string): Promise<string> {
  const res = await api(target, "POST", `${CRDT}/${assetId}/ws-ticket`, { cookie: who.cookie });
  return (await json<{ ticket: string }>(res, 201)).ticket;
}

export interface Joined {
  socket: DocSocket;
  sync: SyncFrame;
  /** The client's document: the SYNC diff is applied to it. */
  doc: Y.Doc;
  generation: number;
}

/**
 * Joins a socket already holding `ticket`: upgrade, auth, HELLO with the state vector of `doc`, and
 * the SYNC diff applied to `doc`. Resolves with the SYNC frame.
 */
export async function joinWith(target: ContractTarget, assetId: string, ticket: string, generation: number, doc = new Y.Doc()): Promise<Joined> {
  const socket = new DocSocket(`${CRDT}/${assetId}/ws`, WEB_ORIGIN, target.openSocket);
  await socket.opened;
  socket.auth(ticket);
  socket.hello(generation, Y.encodeStateVector(doc));
  const sync = decodeSync((await socket.next(TAG.SYNC)).body);
  Y.applyUpdate(doc, sync.diff);
  return { socket, sync, doc, generation: sync.generation };
}

/** Joins `who` to `assetId` with a fresh ticket and the generation from GET state. */
export async function join(target: ContractTarget, who: Person, assetId: string, doc = new Y.Doc()): Promise<Joined> {
  const { generation } = await fetchState(target, who, assetId);
  return joinWith(target, assetId, await docTicket(target, who, assetId), generation, doc);
}

export async function createAsset(target: ContractTarget, who: Person, kind: AssetKind, title = "Launch plan"): Promise<Asset> {
  // A closed kind is no longer created through the API; these suites are about documents, so
  // they keep using one that already exists (workspace-fixtures.ts `oldAsset`).
  if (kind === "doc" || kind === "sheet" || kind === "slide") return oldAsset(target, who, kind, title);
  return json<Asset>(await api(target, "POST", ASSETS, { cookie: who.cookie, body: { kind, title } }), 201);
}

/** Grants `who` `role` on `assetId`, as `owner`. Expects the grant to be new (201). */
export async function grant(target: ContractTarget, owner: Person, assetId: string, who: Person, role: GrantRole): Promise<void> {
  const res = await api(target, "POST", `${ASSETS}/${assetId}/grants`, { cookie: owner.cookie, body: { email: who.email, role } });
  await json(res, 201);
}

/** A grant row as the sharing routes return it; only the fields the helpers below use. */
export interface GrantRow {
  id: string;
  role: GrantRole;
}

/** Grants `who` `role` on `assetId`, as `owner`, and returns the new grant's id (201). */
export async function grantWithId(target: ContractTarget, owner: Person, assetId: string, who: Person, role: GrantRole): Promise<string> {
  const res = await api(target, "POST", `${ASSETS}/${assetId}/grants`, { cookie: owner.cookie, body: { email: who.email, role } });
  return (await json<GrantRow>(res, 201)).id;
}

/** Grants the user group `groupId` `role` on `assetId`, as `owner`, and returns the new grant's id (201). */
export async function grantGroup(target: ContractTarget, owner: Person, assetId: string, groupId: string, role: GrantRole): Promise<string> {
  const res = await api(target, "POST", `${ASSETS}/${assetId}/grants`, { cookie: owner.cookie, body: { groupId, role } });
  return (await json<GrantRow>(res, 201)).id;
}

/** Deletes one grant as `owner` (204). */
export async function deleteGrant(target: ContractTarget, owner: Person, assetId: string, grantId: string): Promise<void> {
  const res = await api(target, "DELETE", `${ASSETS}/${assetId}/grants/${grantId}`, { cookie: owner.cookie });
  expect(res.status).toBe(204);
}

/** Changes one grant's role as `owner` (200, and the returned row carries the new role). */
export async function setGrantRole(target: ContractTarget, owner: Person, assetId: string, grantId: string, role: GrantRole): Promise<void> {
  const res = await api(target, "PATCH", `${ASSETS}/${assetId}/grants/${grantId}`, { cookie: owner.cookie, body: { role } });
  const updated = await json<GrantRow>(res, 200);
  expect(updated.id).toBe(grantId);
  expect(updated.role).toBe(role);
}

/** Creates a user group holding `memberIds` as `caller` (201) and returns its id. */
export async function createGroup(target: ContractTarget, caller: Person, memberIds: string[]): Promise<string> {
  const handle = `g-${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
  const res = await api(target, "POST", GROUPS, { cookie: caller.cookie, body: { handle, name: "Launch crew", memberIds } });
  return (await json<{ id: string }>(res, 201)).id;
}

/** A new organization with its owner and one doc the owner made. Org tuples are synced so grants work. */
export async function ownedDoc(target: ContractTarget, kind: AssetKind = "doc"): Promise<{ owner: Person; asset: Asset }> {
  const owner = await person(target, "owner");
  await syncOrgTuples(target, owner.orgId);
  return { owner, asset: await createAsset(target, owner, kind) };
}

/** A member of the owner's organization, granted `role` on the asset. */
export async function sharedWith(target: ContractTarget, owner: Person, assetId: string, role: GrantRole): Promise<Person> {
  const who = await person(target, "member", owner.orgId);
  await grant(target, owner, assetId, who, role);
  return who;
}

/** Trashes an asset in SQL: the trash route is not built yet (W4-2d). */
export async function trashAsset(assetId: string): Promise<void> {
  await exec("UPDATE workspace_assets SET trashed_at = now(), purge_at = now() + interval '30 days' WHERE id = $1", assetId);
}

/** Rows of `crdt_snapshots` of kind `checkpoint` for the asset; read through the suites' SQL helper. */
export async function checkpointCount(assetId: string): Promise<number> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  const [row] = await query<{ n: number }>(url, "SELECT count(*)::int AS n FROM crdt_snapshots WHERE asset_id = $1 AND kind = 'checkpoint'", assetId);
  return row.n;
}

/** Polls `check` every `stepMs` until it is true or `timeoutMs` has passed. Used only for database state. */
export async function eventually(check: () => Promise<boolean>, timeoutMs: number, stepMs = 250): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await Bun.sleep(stepMs);
  }
}

// ---- Documents

/** Runs `edit` on `doc` and returns the update it made, the way the editor sends its change. */
export function editOf(doc: Y.Doc, edit: () => void): Uint8Array {
  const before = Y.encodeStateVector(doc);
  doc.transact(edit);
  return Y.encodeStateAsUpdate(doc, before);
}

/** A y-tiptap paragraph: an XmlElement named `paragraph` holding one XmlText with `words`. */
export function appendParagraph(doc: Y.Doc, words: string, root = ROOT): void {
  const fragment = doc.getXmlFragment(root);
  const paragraph = new Y.XmlElement("paragraph");
  fragment.insert(fragment.length, [paragraph]);
  const run = new Y.XmlText();
  paragraph.insert(0, [run]);
  run.insert(0, words);
}

/** An element with attributes, appended to `root`. Used for an image and for elements the schema refuses. */
export function appendElement(doc: Y.Doc, name: string, attrs: Record<string, string> = {}, root = ROOT): void {
  const fragment = doc.getXmlFragment(root);
  const element = new Y.XmlElement(name);
  fragment.insert(fragment.length, [element]);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
}

/** The XML of a root fragment as Yjs prints it, such as `<paragraph>Hello</paragraph>`. */
export function xmlOf(doc: Y.Doc, root = ROOT): string {
  return doc.getXmlFragment(root).toString();
}

/** A fresh document holding one whole state, as GET state returns it. */
export function docOfState(update: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return doc;
}

/** True when both documents hold the same items and the same deletions. */
export function sameState(a: Y.Doc, b: Y.Doc): boolean {
  return Y.equalSnapshots(Y.snapshot(a), Y.snapshot(b));
}

/**
 * Expects every struct of `update` to start at or after the clock `have` already holds for its
 * client: the diff carries only what the client lacks.
 */
export function expectOnlyMissing(update: Uint8Array, haveStateVector: Uint8Array): void {
  const have = Y.decodeStateVector(haveStateVector);
  const { structs } = Y.decodeUpdate(update);
  expect(structs.length).toBeGreaterThan(0);
  for (const struct of structs) {
    expect(struct.id.clock).toBeGreaterThanOrEqual(have.get(struct.id.client) ?? 0);
  }
}
