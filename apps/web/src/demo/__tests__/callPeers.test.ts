import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import usersFixture from '../fixtures/users.json';
import { directConversationBetween } from '../callPeerPersonas';
import { createDemoRuntime } from '../index';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const ALEX = usersFixture.find((u) => u.name === 'Alex Morgan')!.id;
const JORDAN = usersFixture.find((u) => u.name === 'Jordan Lee')!.id;
const ELENA = usersFixture.find((u) => u.name === 'Elena Rossi')!.id;
const MAYA = usersFixture.find((u) => u.name === 'Maya Patel')!.id;

type Demo = ReturnType<typeof createDemoRuntime>;

interface CallWire {
  id: string;
  state: string;
  endReason: string | null;
  initiatorId: string;
  myState: string | null;
  ringExpiresAt: string | null;
}

/** Lets the request chains started by fired timers run to their end. */
async function settle(): Promise<void> {
  for (let i = 0; i < 60; i += 1) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  await settle();
}

async function request(demo: Demo, path: string, method: string, body?: unknown): Promise<Response> {
  return demo.fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function dmOf(store: DemoStore, other: string, me: string = ALEX): string {
  const conv = directConversationBetween(store, me, other);
  if (!conv) throw new Error('no direct conversation');
  return conv.id;
}

async function startCall(demo: Demo, conversationId: string): Promise<CallWire> {
  const res = await request(demo, '/v1/calls', 'POST', {
    conversationId,
    mediaKind: 'audio',
    clientId: crypto.randomUUID(),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as CallWire;
}

async function readCall(demo: Demo, callId: string): Promise<CallWire> {
  const res = await request(demo, `/v1/calls/${callId}`, 'GET');
  return (await res.json()) as CallWire;
}

async function activeCalls(demo: Demo): Promise<CallWire[]> {
  const res = await request(demo, '/v1/calls/active', 'GET');
  return ((await res.json()) as { data: CallWire[] }).data;
}

describe('Door 1 colleagues answer calls', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('answers a ring 3 s after it starts, not before', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    const call = await startCall(demo, dmOf(store, JORDAN));

    await advance(2_900);
    expect((await readCall(demo, call.id)).state).toBe('ringing');

    await advance(200);
    expect((await readCall(demo, call.id)).state).toBe('active');
  });

  it('declines a ring for Elena Rossi, so the call ends declined', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    const call = await startCall(demo, dmOf(store, ELENA));

    await advance(3_000);
    const ended = await readCall(demo, call.id);
    expect(ended.state).toBe('ended');
    expect(ended.endReason).toBe('declined');

    const messages = store.chat.messagesByConversation.get(dmOf(store, ELENA)) ?? [];
    expect(messages.filter((m) => m.system?.type === 'call_declined').map((m) => m.body)).toEqual([
      'Declined audio call from Alex Morgan.',
    ]);
    expect(messages.some((m) => m.system?.type === 'call_missed')).toBe(false);
  });

  it('ends a ring that nobody answers as missed through the ticker after 30 s', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    const conversationId = dmOf(store, MAYA);
    const call = await startCall(demo, conversationId);

    await advance(29_000);
    expect((await readCall(demo, call.id)).state).toBe('ringing');

    await advance(2_000);
    const ended = await readCall(demo, call.id);
    expect(ended.state).toBe('ended');
    expect(ended.endReason).toBe('missed');

    const messages = store.chat.messagesByConversation.get(conversationId) ?? [];
    expect(messages.some((m) => m.system?.type === 'call_missed')).toBe(true);
  });

  it('ends a call with a colleague the admin deactivates through the ticker', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    const call = await startCall(demo, dmOf(store, JORDAN));
    await advance(3_000);
    expect((await readCall(demo, call.id)).state).toBe('active');

    expect((await request(demo, `/v1/admin/users/${JORDAN}/deactivate`, 'POST')).status).toBe(200);
    await advance(5_000);
    const ended = await readCall(demo, call.id);
    expect(ended.state).toBe('ended');
    expect(ended.endReason).toBe('completed');
  });

  it('calls the acting user back once, 8 s after Elena Rossi declined', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    const first = await startCall(demo, dmOf(store, ELENA));

    await advance(3_000);
    expect((await readCall(demo, first.id)).endReason).toBe('declined');

    await advance(7_000);
    expect((await activeCalls(demo)).filter((c) => c.initiatorId === ELENA)).toHaveLength(0);

    await advance(1_000);
    const callbacks = (await activeCalls(demo)).filter((c) => c.initiatorId === ELENA);
    expect(callbacks).toHaveLength(1);
    expect(callbacks[0].state).toBe('ringing');

    // The acting user does not answer, so the callback runs out too, and Elena does not call again.
    await advance(60_000);
    expect(store.calls.calls.size).toBe(2);
    expect((await activeCalls(demo)).filter((c) => c.initiatorId === ELENA)).toHaveLength(0);
  });

  it('calls the acting user back after Maya Patel let the ring run out', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    await startCall(demo, dmOf(store, MAYA));

    await advance(30_000);
    await advance(7_000);
    expect((await activeCalls(demo)).filter((c) => c.initiatorId === MAYA)).toHaveLength(0);

    await advance(1_000);
    const callbacks = (await activeCalls(demo)).filter((c) => c.initiatorId === MAYA);
    expect(callbacks).toHaveLength(1);
    expect(callbacks[0].state).toBe('ringing');
  });

  it('never answers for the acting user', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    const call = await startCall(demo, dmOf(store, JORDAN));

    await demo.fetch.setActingUser(JORDAN);
    await advance(10_000);

    const mine = await readCall(demo, call.id);
    expect(mine.state).toBe('ringing');
    expect(mine.myState).toBe('ringing');
  });

  it('shows a ring that is still running to the persona that switches in', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    const call = await startCall(demo, dmOf(store, MAYA));

    await advance(10_000);
    demo.fetch.setActingUser(MAYA);

    const [seen] = await activeCalls(demo);
    expect(seen.id).toBe(call.id);
    expect(seen.state).toBe('ringing');
    expect(seen.myState).toBe('ringing');
    expect(Date.parse(seen.ringExpiresAt ?? '')).toBeGreaterThan(Date.now());
  });

  it('starts new sessions after a reset, so the colleagues answer again', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    const before = await startCall(demo, dmOf(store, JORDAN));
    await advance(3_500);
    expect((await readCall(demo, before.id)).state).toBe('active');

    demo.fetch.reset();
    expect(store.sessions.size).toBeGreaterThan(0);

    const after = await startCall(demo, dmOf(store, JORDAN));
    await advance(3_500);
    expect((await readCall(demo, after.id)).state).toBe('active');
  });

  it('does nothing without the Door 1 runtime, so the contract transport stays as it was', async () => {
    const store = new DemoStore();
    const plain = createDemoFetchWithStore(store);
    const plainDemo = { fetch: plain } as unknown as Demo;
    const call = await startCall(plainDemo, dmOf(store, JORDAN));

    await advance(10_000);
    expect((await readCall(plainDemo, call.id)).state).toBe('ringing');

    const transportSource = readFileSync(join(import.meta.dir, '..', 'transport.ts'), 'utf8');
    expect(transportSource).not.toContain('callPeers');
  });
});
