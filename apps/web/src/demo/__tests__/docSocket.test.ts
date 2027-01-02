// What only the demo's document socket does: it runs in the browser demo (no cookie, no Origin), loads
// its room late, rechecks after requests, shares its documents with the version routes, and can be
// reset. What it shares with the server is in tests/contract/doc-sync-*. Numbers are the plan's items.
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import * as Y from 'yjs';
import { openDocSocket } from '../../api/docSocket';
import { issueDocumentTicket } from '../../api/clients/docSync';
import { listDocumentVersions, nameLiveVersion, readVersionState, restoreVersion } from '../../api/clients/docVersions';
import { createFetchTransport } from '../../api/http';
import { addParagraph, linesOf } from '../../lib/docSync/__tests__/support/docs';
import * as wire from '../../lib/docSync/__tests__/support/wire';
import { decodeServerFrame, encodeAuth } from '../../lib/docSync/frames';
import type { DocSocket, ServerFrame } from '../../lib/docSync/types';
import { getOrOpenDemoRoom, loadCodec } from '../docRoom';
import { createDemoDocSocketClass, type DemoDocSocketOptions } from '../docSocket';
import orgFixture from '../fixtures/org.json';
import { buildSessionSetCookie } from '../http';
import { DemoStore } from '../store';
import { createDemoFetchWithStore, DEFAULT_DEMO_USER } from '../transport';

const LAUNCH = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const OTHER_PERSON = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';

function demo(options: DemoDocSocketOptions = {}) {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { capabilities: ['workspace', 'docs.versions'] });
  const transport = createFetchTransport({ fetch, baseUrl: '' });
  return { store, fetch, transport, Socket: createDemoDocSocketClass(store, options) };
}
type Demo = ReturnType<typeof demo>;

const open: DocSocket[] = [];
afterEach(() => {
  for (const socket of open.splice(0)) socket.close();
  setSystemTime();
});

async function until(what: string, holds: () => boolean, ms = 2000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!holds()) {
    if (performance.now() > deadline) throw new Error(`not ${what} after ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class Member {
  readonly frames: ServerFrame[] = [];
  readonly socket: DocSocket;
  readonly doc = new Y.Doc();
  unreadable = 0;
  opened = false;
  closed: number | null = null;

  constructor(app: Demo, assetId: string) {
    this.socket = openDocSocket(`ws://demo.invalid/v1/crdt/${assetId}/ws`, app.Socket);
    open.push(this.socket);
    this.socket.onOpen = () => {
      this.opened = true;
    };
    this.socket.onMessage = (data) => {
      const frame = decodeServerFrame(data);
      if (!frame) this.unreadable += 1;
      else this.frames.push(frame);
      if (frame?.type === 'sync') Y.applyUpdate(this.doc, frame.diff);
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

  hello(generation: number): void {
    this.socket.send(wire.helloFrame(generation, Y.encodeStateVector(new Y.Doc())));
  }

  /** Sends one new paragraph without waiting. */
  send(generation: number, words: string): void {
    const before = Y.encodeStateVector(this.doc);
    addParagraph(this.doc, words);
    this.socket.send(wire.updateFrame(generation, Y.encodeStateAsUpdate(this.doc, before)));
  }

  async write(generation: number, words: string): Promise<void> {
    const acks = this.count('ack');
    this.send(generation, words);
    await until('acknowledged', () => this.count('ack') > acks);
  }

  async ends(code: number): Promise<void> {
    await until(`closed ${code}`, () => this.closed !== null);
    expect(this.closed).toBe(code);
  }
}

const ticketOf = (app: Demo, assetId: string) => issueDocumentTicket(app.transport, assetId, new AbortController().signal);

/** Ticket, auth and HELLO; resolves once the socket has SYNC or is closed. */
async function join(app: Demo, assetId = LAUNCH, generation = 1): Promise<Member> {
  const ticket = await ticketOf(app, assetId);
  const member = new Member(app, assetId);
  await until('open', () => member.opened || member.closed !== null);
  member.socket.send(encodeAuth(ticket));
  member.hello(generation);
  await until('synced or closed', () => member.count('sync') > 0 || member.closed !== null);
  return member;
}

const stored = async (app: Demo) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(await (await app.fetch(`/v1/crdt/${LAUNCH}/state`)).arrayBuffer()));
  return linesOf(doc);
};

// Items 4 and 11: what needs the clock moved.
describe('time', () => {
  test('a ticket stops working after 30 seconds', async () => {
    const app = demo();
    const ticket = await ticketOf(app, LAUNCH);
    setSystemTime(new Date(Date.now() + 31_000));
    const member = new Member(app, LAUNCH);
    await until('open', () => member.opened);
    member.socket.send(encodeAuth(ticket));
    await member.ends(4401);
  });

  test('the ban after three refused frames lasts five minutes', async () => {
    const app = demo();
    for (let strike = 0; strike < 3; strike += 1) {
      const member = await join(app);
      member.socket.send('not a frame');
      await member.ends(4400);
    }
    const banned = await join(app);
    await banned.ends(4429);
    setSystemTime(new Date(Date.now() + 5 * 60_000 + 1000));
    expect((await join(app)).count('sync')).toBe(1);
  });
});

// Item 9.
test('a socket that sends no auth or no HELLO in time is closed as a timeout', async () => {
  const app = demo({ authTimeoutMs: 40, helloTimeoutMs: 40 });
  const joined = await join(app);
  const silent = new Member(app, LAUNCH);
  const ticket = await ticketOf(app, LAUNCH);
  const halfway = new Member(app, LAUNCH);
  await until('open', () => silent.opened && halfway.opened);
  halfway.socket.send(encodeAuth(ticket));
  for (const member of [silent, halfway]) {
    await member.ends(4408);
    expect(member.errors()).toEqual(['timeout']);
  }
  await joined.write(1, 'Still here');
});

test('a listener object is removed like a function', async () => {
  const app = demo();
  const socket = new app.Socket(`ws://demo.invalid/v1/crdt/${LAUNCH}/ws`);
  const heard: string[] = [];
  const removed = { handleEvent: () => heard.push('removed') };
  socket.addEventListener('open', removed);
  socket.addEventListener('open', { handleEvent: () => heard.push('kept') });
  socket.removeEventListener('open', removed);
  await until('open', () => heard.length > 0);
  expect(heard).toEqual(['kept']);
  socket.close();
});

// Item 15.
describe('the room loads after the socket has opened', () => {
  test('what arrives while it loads is kept, in order', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = demo({ loadRoom: () => gate.then(() => import('../docRoom')) });
    const ticket = await ticketOf(app, LAUNCH);
    const member = new Member(app, LAUNCH);
    await until('open', () => member.opened);
    member.socket.send(encodeAuth(ticket));
    member.hello(1);
    member.send(1, 'First while loading');
    member.send(1, 'Second while loading');
    expect(member.frames).toEqual([]);
    release();
    await until('acknowledged twice', () => member.count('ack') === 2);
    expect(member.frames.map((frame) => frame.type)).toEqual(['sync', 'ack', 'ack']);
    const lines = await stored(app);
    expect(lines).toContain('First while loading');
    expect(lines.indexOf('Second while loading')).toBe(lines.indexOf('First while loading') + 1);
  });

  test('a frame over the limit waits its turn behind HELLO and the changes before it', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = demo({ loadRoom: () => gate.then(() => import('../docRoom')) });
    const ticket = await ticketOf(app, LAUNCH);
    const member = new Member(app, LAUNCH);
    await until('open', () => member.opened);
    member.socket.send(encodeAuth(ticket));
    member.hello(1);
    member.send(1, 'Typed while loading');
    member.socket.send(new Uint8Array(1024 * 1024 + 1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(member.closed).toBeNull();
    release();
    await member.ends(1009);
    expect(member.frames.map((frame) => frame.type)).toEqual(['sync', 'ack']);
    expect(await stored(app)).toContain('Typed while loading');
  });

  test('a load that fails closes 1013, and the next socket tries again', async () => {
    let offline = true;
    const app = demo({
      loadRoom: () => (offline ? Promise.reject(new Error('chunk not fetched')) : import('../docRoom')),
    });
    const first = await join(app);
    await first.ends(1013);
    expect(first.frames).toEqual([]);
    offline = false;
    expect((await join(app)).count('sync')).toBe(1);
  });
});

// Item 29.
describe('after a request that changes something', () => {
  test('signing out of the browser demo closes its sockets as unauthenticated', async () => {
    const app = demo();
    const member = await join(app);
    expect((await app.fetch('/v1/auth/logout', { method: 'POST' })).status).toBe(204);
    await member.ends(4401);
    expect(member.errors()).toEqual(['unauthenticated']);
  });

  test('signing out ends a ticket that was not used yet', async () => {
    const app = demo();
    const ticket = await ticketOf(app, LAUNCH);
    expect((await app.fetch('/v1/auth/logout', { method: 'POST' })).status).toBe(204);
    const member = new Member(app, LAUNCH);
    await until('open', () => member.opened);
    member.socket.send(encodeAuth(ticket));
    await member.ends(4401);
    expect(member.errors()).toEqual(['unauthenticated']);
  });

  test('acting as another person closes the sockets of the one before', async () => {
    const app = demo();
    const member = await join(app);
    app.fetch.setActingUser(OTHER_PERSON);
    await member.ends(4401);
    expect(member.errors()).toEqual(['unauthenticated']);
  });

  test('a ticket from before a sign-out stays ended when the same person signs in again', async () => {
    const app = demo();
    const ticket = await ticketOf(app, LAUNCH);
    expect((await app.fetch('/v1/auth/logout', { method: 'POST' })).status).toBe(204);
    const signIn = await app.fetch('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: DEFAULT_DEMO_USER.email, password: 'demo' }),
    });
    expect(signIn.status).toBe(200);
    const member = new Member(app, LAUNCH);
    await until('open', () => member.opened);
    member.socket.send(encodeAuth(ticket));
    await member.ends(4401);
  });

  test('a ticket from before a change of person stays ended after the change back', async () => {
    const app = demo();
    const ticket = await ticketOf(app, LAUNCH);
    app.fetch.setActingUser(OTHER_PERSON);
    app.fetch.setActingUser(DEFAULT_DEMO_USER.id);
    const member = new Member(app, LAUNCH);
    await until('open', () => member.opened);
    member.socket.send(encodeAuth(ticket));
    await member.ends(4401);
  });

  test('choosing the person who is already acting ends nothing', async () => {
    const app = demo();
    const ticket = await ticketOf(app, LAUNCH);
    const member = await join(app);
    app.fetch.setActingUser(DEFAULT_DEMO_USER.id);
    const late = new Member(app, LAUNCH);
    await until('open', () => late.opened);
    late.socket.send(encodeAuth(ticket));
    late.hello(1);
    await until('synced', () => late.count('sync') === 1);
    await member.write(1, 'Still here');
  });

  test('deactivating the person of the browser demo closes their socket as unauthenticated', async () => {
    const app = demo();
    app.fetch.setActingUser(OTHER_PERSON);
    const member = await join(app);
    expect(member.count('sync')).toBe(1);
    // An owner elsewhere, signed in with a cookie of their own.
    app.store.createSession('owner-session', DEFAULT_DEMO_USER.id, orgFixture.id);
    const answer = await app.fetch(`/v1/admin/users/${OTHER_PERSON}/deactivate`, {
      method: 'POST',
      headers: { Cookie: buildSessionSetCookie('owner-session').split(';')[0] },
    });
    expect(answer.status).toBe(200);
    await member.ends(4401);
    expect(member.errors()).toEqual(['unauthenticated']);
  });

  test('a restore is refused and the sockets stay open', async () => {
    const app = demo();
    const member = await join(app);
    const versions = (await listDocumentVersions(app.transport, LAUNCH)).data;
    let code: string | undefined;
    try {
      await restoreVersion(app.transport, LAUNCH, versions[versions.length - 1].id, 1);
    } catch (e) {
      code = (e as { code?: string }).code;
    }
    expect(code).toBe('conflict');
    expect(member.closed).toBeNull();
    await member.write(1, 'Still here after the refusal');
  });

  test('a reset of the demo closes every socket 1001 and drops the rooms', async () => {
    const app = demo();
    const member = await join(app);
    await member.write(1, 'Only before the reset');
    app.fetch.reset();
    await member.ends(1001);
    expect(member.errors()).toEqual([]);
    const after = await join(app);
    expect(linesOf(after.doc)).not.toContain('Only before the reset');
  });
});

const refusedRestore = async (app: Demo) => {
  const versions = (await listDocumentVersions(app.transport, LAUNCH)).data;
  let code: string | undefined;
  try {
    await restoreVersion(app.transport, LAUNCH, versions[versions.length - 1].id, 1);
  } catch (e) {
    code = (e as { code?: string }).code;
  }
  expect(code).toBe('conflict');
};
const hasRoom = (app: Demo) => app.store.docVersions.sockets.roomOf(LAUNCH) !== undefined;

describe('a room nobody is in', () => {
  test('a refused HELLO leaves no room behind, and a refused restore leaves the generation as it was', async () => {
    const app = demo();
    const refusedHello = async (code: number, hello: Uint8Array, before = () => {}) => {
      const ticket = await ticketOf(app, LAUNCH);
      const member = new Member(app, LAUNCH);
      await until('open', () => member.opened);
      member.socket.send(encodeAuth(ticket));
      before();
      member.socket.send(hello);
      await member.ends(code);
      expect([code, hasRoom(app)]).toEqual([code, false]);
    };
    const good = wire.helloFrame(1, Y.encodeStateVector(new Y.Doc()));
    await refusedHello(4409, wire.helloFrame(7, Y.encodeStateVector(new Y.Doc())));
    await refusedHello(4400, wire.helloFrame(1, Uint8Array.of(0x80)));
    const asset = app.store.workspace.assets.get(LAUNCH)!;
    await refusedHello(4403, good, () => {
      asset.trashedAt = app.store.nowIso();
    });
    asset.trashedAt = null;
    await refusedHello(4429, good, () => {
      for (let strike = 0; strike < 3; strike += 1) app.store.docVersions.sockets.recordStrike(DEFAULT_DEMO_USER.id, LAUNCH);
    });
    setSystemTime(new Date(Date.now() + 5 * 60_000 + 1000));
    await refusedRestore(app);
    expect((await join(app, LAUNCH, 1)).count('sync')).toBe(1);
  });

  test('a refused restore drops no room that stands empty', async () => {
    const app = demo();
    getOrOpenDemoRoom(app.store, LAUNCH, await loadCodec());
    await refusedRestore(app);
    expect(hasRoom(app)).toBe(true);
    expect((await join(app, LAUNCH, 1)).count('sync')).toBe(1);
  });
});

// Item 30.
describe('the version routes see the room', () => {
  test('naming the live state keeps what was just typed, and a refused restore changes nothing', async () => {
    const app = demo();
    const member = await join(app);
    await member.write(1, 'Launch moves to March');
    const march = await nameLiveVersion(app.transport, LAUNCH, 'March plan');
    const read = async (versionId: string) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, await readVersionState(app.transport, LAUNCH, versionId));
      return linesOf(doc);
    };
    expect(await read(march.id)).toContain('Launch moves to March');

    await member.write(1, 'Second thoughts');
    let code: string | undefined;
    try {
      await restoreVersion(app.transport, LAUNCH, march.id, 1);
    } catch (e) {
      code = (e as { code?: string }).code;
    }
    expect(code).toBe('conflict');
    expect(member.closed).toBeNull();
    expect(linesOf(member.doc)).toContain('Launch moves to March');
    expect(linesOf(member.doc)).toContain('Second thoughts');
  });

  test('a state replaced behind the room is what the next one to join gets', async () => {
    const app = demo();
    const before = await join(app);
    await before.write(1, 'Typed in the room');
    const imported = new Y.Doc();
    addParagraph(imported, 'Replaced by the import');
    app.store.docVersions.write(LAUNCH, Y.encodeStateAsUpdate(imported));
    // Whoever was in the old room reads again; writing on would put the old text back.
    await before.ends(4409);
    expect(before.errors()).toEqual(['state_refetch']);
    const next = await join(app);
    expect(linesOf(next.doc)).toEqual(['Replaced by the import']);
    await next.write(1, 'Typed after the import');
    expect(await stored(app)).toEqual(['Replaced by the import', 'Typed after the import']);
  });
});

// Item 31.
test('a socket gets one SYNC, of the HELLO generation, before anything else, and only readable frames', async () => {
  const app = demo();
  const one = await join(app);
  const two = await join(app);
  await one.write(1, 'Agenda');
  one.socket.send(wire.jsonFrame(wire.TAG.awareness, { caret: 1 }));
  await two.write(1, 'Minutes');
  await until('both passed on', () => one.count('update') === 1 && two.count('update') === 1);
  await until('presence passed on', () => two.count('awareness') === 1);
  for (const member of [one, two]) {
    expect(member.unreadable).toBe(0);
    expect(member.count('sync')).toBe(1);
    expect(member.frames[0]).toMatchObject({ type: 'sync', generation: 1 });
  }
  const stale = await join(app, LAUNCH, 7);
  await stale.ends(4409);
  expect(stale.frames.map((frame) => frame.type)).toEqual(['error']);
});

describe('what the room refuses', () => {
  test('a refused change leaves nothing behind that a good change to the same paragraph meets', async () => {
    const app = demo();
    const careless = await join(app);
    const careful = await join(app);
    const block = (member: Member) => member.doc.getXmlFragment('default').get(0) as Y.XmlElement;
    const change = (member: Member, edit: () => void) => {
      const before = Y.encodeStateVector(member.doc);
      edit();
      member.socket.send(wire.updateFrame(1, Y.encodeStateAsUpdate(member.doc, before)));
    };
    change(careless, () => block(careless).setAttribute('onclick', 'open()'));
    await careless.ends(4400);
    change(careful, () => (block(careful).get(0) as Y.XmlText).insert(0, 'Reviewed. '));
    await until('acknowledged', () => careful.count('ack') === 1 || careful.closed !== null);
    expect(careful.closed).toBeNull();
    expect((await stored(app))[0]).toStartWith('Reviewed. ');
  });

  test('presence that is no valid UTF-8 is an invalid request', async () => {
    const app = demo();
    const member = await join(app);
    member.socket.send(Uint8Array.of(wire.TAG.awareness, ...new TextEncoder().encode('{"cursor":"'), 0xff, 0x22, 0x7d));
    await member.ends(4400);
    expect(member.errors()).toEqual(['invalid_request']);
  });

  test('a sign-in text that names a field twice is refused', async () => {
    const app = demo();
    const ticket = await ticketOf(app, LAUNCH);
    const member = new Member(app, LAUNCH);
    await until('open', () => member.opened);
    member.socket.send(`{"type":"auth","type":"auth","ticket":${JSON.stringify(ticket)}}`);
    await member.ends(4401);
  });
});
