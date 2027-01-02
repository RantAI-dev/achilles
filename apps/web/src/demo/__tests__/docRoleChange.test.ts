// A right changed while the demo's document socket stays: the member is told, as by the server.
import { afterEach, describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { openDocSocket } from '../../api/docSocket';
import { issueDocumentTicket } from '../../api/clients/docSync';
import { createFetchTransport } from '../../api/http';
import { addParagraph } from '../../lib/docSync/__tests__/support/docs';
import * as wire from '../../lib/docSync/__tests__/support/wire';
import { decodeServerFrame, encodeAuth } from '../../lib/docSync/frames';
import type { DocSocket } from '../../lib/docSync/types';
import { createDemoDocSocketClass } from '../docSocket';
import orgFixture from '../fixtures/org.json';
import { buildSessionSetCookie } from '../http';
import { DemoStore } from '../store';
import { createDemoFetchWithStore, DEFAULT_DEMO_USER } from '../transport';

const OTHER_PERSON = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';
type Role = keyof typeof wire.ROLE_BYTES;

const open: DocSocket[] = [];
afterEach(() => {
  for (const socket of open.splice(0)) socket.close();
});

async function until(what: string, holds: () => boolean): Promise<void> {
  const deadline = performance.now() + 2000;
  while (!holds()) {
    if (performance.now() > deadline) throw new Error(`not ${what} after 2000 ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A new document of the demo's user, joined by another person who holds `role` on it. */
async function sharedAs(role: Role) {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, { capabilities: ['workspace', 'docs.versions'] });
  store.createSession('owner-session', DEFAULT_DEMO_USER.id, orgFixture.id);
  const cookie = buildSessionSetCookie('owner-session').split(';')[0];
  const asOwner = async (method: string, path: string, body: unknown): Promise<{ id: string }> => {
    const headers = { Cookie: cookie, 'Content-Type': 'application/json' };
    const answer = await fetch(path, { method, headers, body: JSON.stringify(body) });
    if (!answer.ok) throw new Error(`${method} ${path} answered ${answer.status}: ${await answer.text()}`);
    return (await answer.json()) as { id: string };
  };
  const assets = '/v1/workspace/assets';
  const asset = await asOwner('POST', assets, { kind: 'base', title: 'Launch notes' });
  store.workspace.assets.get(asset.id)!.kind = 'doc';
  const grants = `${assets}/${asset.id}/grants`;
  const { id: grantId } = await asOwner('POST', grants, { email: store.users.get(OTHER_PERSON)!.email, role });
  fetch.setActingUser(OTHER_PERSON);

  const transport = createFetchTransport({ fetch, baseUrl: '' });
  const ticket = await issueDocumentTicket(transport, asset.id, new AbortController().signal);
  const socket = openDocSocket(`ws://demo.invalid/v1/crdt/${asset.id}/ws`, createDemoDocSocketClass(store));
  open.push(socket);
  const frames: Uint8Array[] = [];
  const doc = new Y.Doc();
  let opened = false;
  let closed: number | null = null;
  socket.onOpen = () => (opened = true);
  socket.onClose = (code) => (closed = code);
  socket.onMessage = (data) => {
    frames.push(new Uint8Array(data));
    const frame = decodeServerFrame(data);
    if (frame?.type === 'sync') Y.applyUpdate(doc, frame.diff);
  };
  await until('open', () => opened);
  socket.send(encodeAuth(ticket));
  socket.send(wire.helloFrame(1, Y.encodeStateVector(new Y.Doc())));
  await until('synced', () => frames.length > 0);

  const tagged = (tag: number) => frames.filter((frame) => frame[0] === tag).map((frame) => [...frame]);
  return {
    closed: () => closed,
    roleFrames: () => tagged(wire.TAG.role),
    setRole: (next: Role) => asOwner('PATCH', `${grants}/${grantId}`, { role: next }),
    async write(words: string): Promise<void> {
      const acks = tagged(wire.TAG.ack).length;
      const before = Y.encodeStateVector(doc);
      addParagraph(doc, words);
      socket.send(wire.updateFrame(1, Y.encodeStateAsUpdate(doc, before)));
      await until('acknowledged', () => tagged(wire.TAG.ack).length > acks);
    },
  };
}

describe('a right changed on an open demo socket', () => {
  test.each(['viewer', 'commenter'] as const)('a %s raised to editor is told, and may write at once', async (role) => {
    const member = await sharedAs(role);
    await member.setRole('editor');
    await until('told', () => member.roleFrames().length > 0);
    expect(member.roleFrames()).toEqual([[8, 2]]);
    await member.write('Agenda from the new editor');
    expect(member.closed()).toBe(null);
  });

  test('a viewer raised to commenter, and lowered again, is told each time', async () => {
    const member = await sharedAs('viewer');
    await member.setRole('commenter');
    await until('told', () => member.roleFrames().length === 1);
    await member.setRole('viewer');
    await until('told again', () => member.roleFrames().length === 2);
    expect(member.roleFrames()).toEqual([[8, 1], [8, 0]]);
  });

  test('the same right again says nothing', async () => {
    const member = await sharedAs('editor');
    await member.setRole('editor');
    await member.write('Still here');
    expect(member.roleFrames()).toEqual([]);
  });

  test('a lowered editor is closed and gets no ROLE frame', async () => {
    const member = await sharedAs('editor');
    await member.setRole('viewer');
    await until('closed', () => member.closed() !== null);
    expect(member.closed()).toBe(4403);
    expect(member.roleFrames()).toEqual([]);
  });
});
