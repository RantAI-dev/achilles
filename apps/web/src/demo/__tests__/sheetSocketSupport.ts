// A demo with a sheet and people on its document socket, each writing with the document model.
import * as Y from 'yjs';
import { openDocSocket } from '../../api/docSocket';
import { createFetchTransport } from '../../api/http';
import * as wire from '../../lib/docSync/__tests__/support/wire';
import { decodeServerFrame, encodeAuth } from '../../lib/docSync/frames';
import type { DocSocket, ServerFrame } from '../../lib/docSync/types';
import { createSheetModel } from '../../modules/workspace/sheets/model/sheetModel';
import type { SheetActions, SheetModel, StoredCell } from '../../modules/workspace/sheets/model/types';
import { createDemoDocSocketClass } from '../docSocket';
import orgFixture from '../fixtures/org.json';
import { buildSessionSetCookie } from '../http';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

export const JORDAN = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';
/** As the harness of the contract opens the demo's socket. */
type HeaderSocket = new (url: string, opts: { headers: Record<string, string> }) => WebSocket;

export function demo() {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { capabilities: ['workspace', 'docs.versions'] });
  const transport = createFetchTransport({ fetch, baseUrl: '' });
  return { store, fetch, transport, Socket: createDemoDocSocketClass(store, {}) };
}
export type Demo = ReturnType<typeof demo>;

export const post = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** A sheet as a row written before sheets were closed: created as a base, then rekinded in the store. */
export async function newSheet(app: Demo): Promise<string> {
  const res = await app.fetch('/v1/workspace/assets', post({ kind: 'base', title: 'Plan' }));
  if (res.status !== 201) throw new Error(`no sheet: ${res.status}`);
  const id = ((await res.json()) as { id: string }).id;
  app.store.workspace.assets.get(id)!.kind = 'sheet';
  return id;
}

/** A model over `state`, to read what a state of a sheet holds. */
export function modelOf(state: Uint8Array): SheetModel {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return createSheetModel(doc, { editable: () => false });
}

/** The cells of the first sheet as `[row, column, content]`, from 1. */
export function cellsOf(model: SheetModel): [number, number, StoredCell][] {
  const [first] = model.sheets();
  if (!first) return [];
  const view = model.view(first.id);
  const cells: [number, number, StoredCell][] = [];
  for (let row = 1; row <= 20; row += 1) {
    for (let col = 1; col <= 10; col += 1) {
      const content = view.cellAt(row, col);
      if (content !== undefined) cells.push([row, col, content]);
    }
  }
  return cells;
}

export async function stateOf(app: Demo, assetId: string): Promise<Uint8Array> {
  return new Uint8Array(await (await app.fetch(`/v1/crdt/${assetId}/state`)).arrayBuffer());
}

export async function until(what: string, holds: () => boolean, ms = 2000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!holds()) {
    if (performance.now() > deadline) throw new Error(`not ${what} after ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const open: DocSocket[] = [];
export function closeAllSockets(): void {
  for (const socket of open.splice(0)) socket.close();
}

export class Member {
  readonly frames: ServerFrame[] = [];
  readonly doc = new Y.Doc();
  readonly socket: DocSocket;
  readonly model: SheetModel;
  opened = false;
  closed: number | null = null;
  /** What the server told this member, not their own writes. */
  private readonly heard = Symbol('server');

  constructor(app: Demo, assetId: string, generation: number, headers: Record<string, string> | undefined) {
    let Socket: new (url: string) => WebSocket = app.Socket;
    if (headers) {
      const signed = headers;
      const Base = app.Socket as unknown as HeaderSocket;
      Socket = class extends Base {
        constructor(url: string) {
          super(url, { headers: signed });
        }
      };
    }
    this.socket = openDocSocket(`ws://demo.invalid/v1/crdt/${assetId}/ws`, Socket);
    open.push(this.socket);
    this.model = createSheetModel(this.doc, { editable: () => true });
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== this.heard) this.socket.send(wire.updateFrame(generation, update));
    });
    this.socket.onOpen = () => {
      this.opened = true;
    };
    this.socket.onMessage = (data) => {
      const frame = decodeServerFrame(data);
      if (!frame) return;
      this.frames.push(frame);
      if (frame.type === 'sync') Y.applyUpdate(this.doc, frame.diff, this.heard);
      if (frame.type === 'update') Y.applyUpdate(this.doc, frame.update, this.heard);
    };
    this.socket.onClose = (code) => {
      this.closed = code;
    };
  }

  count(type: ServerFrame['type']): number {
    return this.frames.filter((frame) => frame.type === type).length;
  }

  errors(): string[] {
    return this.frames.flatMap((frame) => (frame.type === 'error' ? [frame.code] : []));
  }

  role(): string | undefined {
    for (const frame of this.frames) if (frame.type === 'sync') return frame.role;
    return undefined;
  }

  get sheet(): string {
    return this.model.sheets()[0]?.id ?? 's1';
  }

  /** Runs an action of the model and waits until every update it sent is acknowledged. */
  async act(run: (actions: SheetActions, sheet: string) => unknown): Promise<void> {
    let sent = 0;
    const count = (_update: Uint8Array, origin: unknown) => {
      if (origin !== this.heard) sent += 1;
    };
    const acks = this.count('ack');
    this.doc.on('update', count);
    const result = await run(this.model.actions, this.sheet);
    this.doc.off('update', count);
    if (sent === 0) throw new Error(`the action wrote nothing: ${JSON.stringify(result)}`);
    await until('acknowledged', () => this.count('ack') >= acks + sent || this.closed !== null);
  }

  write(row: number, col: number, content: StoredCell): Promise<void> {
    return this.act((actions, sheet) => actions.setCells(sheet, [[row, col, content]]));
  }

  async ends(code: number): Promise<void> {
    await until(`closed ${code}`, () => this.closed !== null);
    if (this.closed !== code) throw new Error(`closed ${this.closed}, not ${code}`);
  }
}

/** The headers of a person signed in beside the one of the browser demo, so that both can be open. */
function signedIn(app: Demo, userId: string): Record<string, string> {
  const token = `session-of-${userId}`;
  app.store.createSession(token, userId, orgFixture.id);
  return { Cookie: buildSessionSetCookie(token).split(';')[0], Origin: 'http://localhost:5173' };
}

/** Ticket, auth and HELLO; resolves once the socket has SYNC or is closed. */
export async function join(app: Demo, assetId: string, { as, generation = 1 }: { as?: string; generation?: number } = {}): Promise<Member> {
  const headers = as === undefined ? undefined : signedIn(app, as);
  const res = await app.fetch(`/v1/crdt/${assetId}/ws-ticket`, { method: 'POST', headers });
  if (res.status !== 201) throw new Error(`no ticket: ${res.status}`);
  const { ticket } = (await res.json()) as { ticket: string };
  const member = new Member(app, assetId, generation, headers);
  await until('open', () => member.opened || member.closed !== null);
  member.socket.send(encodeAuth(ticket));
  member.socket.send(wire.helloFrame(generation, Y.encodeStateVector(new Y.Doc())));
  await until('synced or closed', () => member.count('sync') > 0 || member.closed !== null);
  return member;
}

/** Gives Jordan `role` on the asset and returns the grant's path. */
export async function share(app: Demo, assetId: string, role: 'viewer' | 'commenter' | 'editor'): Promise<string> {
  const email = app.store.users.get(JORDAN)!.email;
  const res = await app.fetch(`/v1/workspace/assets/${assetId}/grants`, post({ email, role }));
  if (res.status !== 201) throw new Error(`no grant: ${res.status}`);
  const { id } = (await res.json()) as { id: string };
  return `/v1/workspace/assets/${assetId}/grants/${id}`;
}
