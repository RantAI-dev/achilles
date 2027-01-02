// People on the document socket of a slide deck in the demo, each writing with the deck model.
import * as Y from 'yjs';
import { openDocSocket } from '../../api/docSocket';
import * as wire from '../../lib/docSync/__tests__/support/wire';
import { decodeServerFrame, encodeAuth } from '../../lib/docSync/frames';
import type { DocSocket, ServerFrame } from '../../lib/docSync/types';
import { createDeckModel } from '../../modules/workspace/slides/model/createDeckModel';
import type { DeckModel } from '../../modules/workspace/slides/model/deckModel';
import orgFixture from '../fixtures/org.json';
import { buildSessionSetCookie } from '../http';
import { type Demo, post, until } from './sheetSocketSupport';

/** The origin of typing. */
export const TEXT = 'text';

/** A deck as a row written before presentations were closed: created as a base, then rekinded in the store. */
export async function newDeck(app: Demo): Promise<string> {
  const res = await app.fetch('/v1/workspace/assets', post({ kind: 'base', title: 'Plan' }));
  if (res.status !== 201) throw new Error(`no deck: ${res.status}`);
  const id = ((await res.json()) as { id: string }).id;
  app.store.workspace.assets.get(id)!.kind = 'slide';
  return id;
}

/** A model over `state`, to read what a state of a deck holds. */
export function modelOf(state: Uint8Array): DeckModel {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return createDeckModel(doc, { textOrigin: TEXT });
}

const open: DocSocket[] = [];
export function closeAllSockets(): void {
  for (const socket of open.splice(0)) socket.close();
}

/** As the harness of the contract opens the demo's socket. */
type HeaderSocket = new (url: string, opts: { headers: Record<string, string> }) => WebSocket;

export class Member {
  readonly frames: ServerFrame[] = [];
  readonly doc = new Y.Doc();
  readonly socket: DocSocket;
  readonly model: DeckModel;
  opened = false;
  closed: number | null = null;
  private sent = 0;
  /** What the server told this member, not their own writes. */
  private readonly heard = Symbol('server');

  constructor(app: Demo, assetId: string, headers: Record<string, string> | undefined) {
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
    this.model = createDeckModel(this.doc, { textOrigin: TEXT });
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === this.heard) return;
      this.sent += 1;
      this.socket.send(wire.updateFrame(1, update));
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

  /** `run` writes at once; what is returned resolves when every update so far is acknowledged. */
  act(run: (model: DeckModel, doc: Y.Doc) => unknown): Promise<void> {
    const before = this.sent;
    const result = run(this.model, this.doc);
    if (this.sent === before) throw new Error(`nothing was written: ${JSON.stringify(result)}`);
    return until('acknowledged', () => this.count('ack') >= this.sent || this.closed !== null);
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
export async function join(app: Demo, assetId: string, { as }: { as?: string } = {}): Promise<Member> {
  const headers = as === undefined ? undefined : signedIn(app, as);
  const res = await app.fetch(`/v1/crdt/${assetId}/ws-ticket`, { method: 'POST', headers });
  if (res.status !== 201) throw new Error(`no ticket: ${res.status}`);
  const { ticket } = (await res.json()) as { ticket: string };
  const member = new Member(app, assetId, headers);
  await until('open', () => member.opened || member.closed !== null);
  member.socket.send(encodeAuth(ticket));
  member.socket.send(wire.helloFrame(1, Y.encodeStateVector(new Y.Doc())));
  await until('synced or closed', () => member.count('sync') > 0 || member.closed !== null);
  return member;
}
