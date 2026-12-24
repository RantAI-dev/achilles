import { describe, expect, test } from 'bun:test';
import { madeUpClient, OFFER, said } from './made.ts';

const joinAnswer = (pingInterval = 5) => said('join', { pingInterval, pingTimeout: 15 });
const offer = (id: number) => said('offer', { type: 'offer', sdp: OFFER, id });

const idOf = ({ value }: { value?: unknown }) => (value as { id: number }).id;

describe('every message of the server is told', () => {
  test('under its name, with enums by name and empty fields present', () => {
    const { client, told } = madeUpClient();
    client.hear(said('update', { participants: [{ identity: 'ben' }] }));
    client.hear(said('leave', { reason: 'ROOM_DELETED' }));
    expect(told.map(({ name }) => name)).toEqual(['signal.update', 'signal.leave']);
    const [ben] = told[0]!.detail.participants as Record<string, unknown>[];
    expect([ben!.identity, ben!.tracks]).toEqual(['ben', []]);
    expect([told[1]!.detail.reason, told[1]!.detail.action]).toEqual(['ROOM_DELETED', 'DISCONNECT']);
  });

  test('and so is the end of the connection', () => {
    const { client, told } = madeUpClient();
    client.closed(1006, 'gone');
    expect(told).toEqual([{ name: 'signal.closed', detail: { code: 1006, reason: 'gone' } }]);
  });
});

describe('the join', () => {
  test('is over with the answer of the server', async () => {
    const { client } = madeUpClient();
    client.hear(joinAnswer());
    expect((await client.joined).pingTimeout).toBe(15);
  });

  test('fails with the reason when the server says goodbye or closes instead', async () => {
    const why = (client: ReturnType<typeof madeUpClient>['client']) => client.joined.then(() => 'joined', (error: Error) => error.message);
    const refused = madeUpClient().client;
    refused.hear(said('leave', { reason: 'JOIN_FAILURE' }));
    expect(await why(refused)).toContain('JOIN_FAILURE');
    const closed = madeUpClient().client;
    closed.closed(1002, '');
    expect(await why(closed)).toContain('1002');
  });
});

describe('pings', () => {
  test('go out in both forms as often as the server asks, until the connection ends', () => {
    const { client, sent, timers } = madeUpClient();
    client.hear(joinAnswer(7));
    expect([...timers.keys()]).toEqual([7000]);
    timers.get(7000)!();
    expect(sent.map(({ case: name }) => name)).toEqual(['ping', 'pingReq']);
    expect(String(sent[0]!.value)).toBe('1234');
    client.closed(1000, '');
    expect(timers.size).toBe(0);
  });

  test('do not go out when the server asks for none', () => {
    const { client, timers } = madeUpClient();
    client.hear(joinAnswer(0));
    expect(timers.size).toBe(0);
  });
});

describe('an offer of the server', () => {
  test('is answered at once with its number', () => {
    const { client, sent, told } = madeUpClient();
    client.hear(offer(3));
    expect(sent.map((m) => [m.case, idOf(m)])).toEqual([['answer', 3]]);
    expect(told.at(-1)).toEqual({ name: 'signal.answered', detail: { id: 3 } });
  });

  test('waits when answers are held, and only the last one is answered then', () => {
    const { client, sent } = madeUpClient(true);
    client.hear(offer(3));
    client.hear(offer(4));
    expect(sent).toEqual([]);
    client.answers(true);
    expect(sent.map((m) => idOf(m))).toEqual([4]);
    client.answers(true);
    expect(sent).toHaveLength(1);
    client.hear(offer(5));
    expect(sent.map((m) => idOf(m))).toEqual([4, 5]);
    client.answers(false);
    client.hear(offer(6));
    expect(sent).toHaveLength(2);
  });
});

test('who asks for tracks names them and wants them', () => {
  const { client, sent } = madeUpClient();
  client.subscribe(['TR_one', 'TR_two']);
  expect(sent.map(({ case: name }) => name)).toEqual(['subscription']);
  const { trackSids, subscribe } = sent[0]!.value as { trackSids: string[]; subscribe: boolean };
  expect([trackSids, subscribe]).toEqual([['TR_one', 'TR_two'], true]);
});

test('who leaves says goodbye first, and somebody who is out says nothing', () => {
  const inside = madeUpClient();
  inside.client.leave();
  expect([inside.cases(), inside.line.closes]).toEqual([['leave'], 1]);
  const out = madeUpClient();
  out.client.closed(1000, '');
  out.client.leave();
  expect([out.cases(), out.line.closes]).toEqual([[], 0]);
});
