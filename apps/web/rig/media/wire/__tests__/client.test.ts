import { describe, expect, test } from 'bun:test';
import { madeUpClient, OFFER, said } from './made.ts';

const why = (client: ReturnType<typeof madeUpClient>['client']) => client.joined.then(() => 'joined', (error: Error) => error.message);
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
    const refused = madeUpClient().client;
    refused.hear(said('leave', { reason: 'JOIN_FAILURE' }));
    expect(await why(refused)).toContain('JOIN_FAILURE');
    const closed = madeUpClient().client;
    closed.closed(1002, '');
    expect(await why(closed)).toContain('1002');
  });
});

describe('what the server sends', () => {
  test('is read as JSON when it is text, and a field nobody knows yet is no fault', () => {
    const { client, told } = madeUpClient();
    client.hear('{"leave":{"reason":"ROOM_DELETED","later":1}}');
    expect([told[0]!.name, told[0]!.detail.reason]).toEqual(['signal.leave', 'ROOM_DELETED']);
  });

  test('and is no message is told, without its words, and ends the join', async () => {
    for (const [frame, kind] of [['hush', 'text'], ['', 'text'], [new Uint8Array([255, 255, 255]), 'bytes']] as const) {
      const { client, told } = madeUpClient();
      client.hear(frame);
      expect(told).toEqual([{ name: 'signal.unreadable', detail: { kind, length: frame.length } }]);
      expect(await why(client)).toBe(`the server sent ${kind} that are no message`);
    }
  });

  test('before the answer to the join ends the join, also when it is empty', async () => {
    const early = madeUpClient().client;
    early.hear(said('update', {}));
    expect(await why(early)).toContain('"update"');
    const empty = madeUpClient().client;
    empty.hear(new Uint8Array());
    expect(await why(empty)).toContain('"unknown"');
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

  test('go out once when the join is answered twice', () => {
    const { client, sent, timers } = madeUpClient();
    client.hear(joinAnswer(5));
    client.hear(joinAnswer(7));
    expect([...timers.keys()]).toEqual([7000]);
    timers.get(7000)!();
    expect(sent).toHaveLength(2);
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

describe('who is told to go', () => {
  const inside = (action: string) => {
    const made = madeUpClient(true);
    made.client.hear(joinAnswer());
    made.client.hear(offer(3));
    made.client.hear(said('leave', { reason: 'ROOM_DELETED', action }));
    return made;
  };

  test('for good says nothing more, waits for the server to close, and closes when the case is over', () => {
    const { client, line, sent, told, timers } = inside('DISCONNECT');
    expect(timers.size).toBe(0);
    client.answers(true);
    client.subscribe(['TR_one']);
    client.hear(joinAnswer());
    expect([sent.length, timers.size, line.closes]).toEqual([0, 0, 0]);
    expect(told.some(({ name }) => name === 'signal.answered')).toBe(false);
    client.leave();
    expect([sent.length, line.closes]).toEqual([0, 1]);
  });

  test('and to come back goes on', () => {
    const { client, cases, timers } = inside('RESUME');
    client.answers(true);
    expect([cases(), timers.size]).toEqual([['answer'], 1]);
  });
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

test('who drops closes without goodbye and stops pings', () => {
  const { client, line, cases, timers } = madeUpClient();
  client.hear(joinAnswer(5));
  expect(timers.size).toBe(1);
  client.drop();
  expect([cases(), line.closes, timers.size]).toEqual([[], 1, 0]);
  client.drop();
  expect(line.closes).toBe(1);
});

test('a resumed client expects reconnect first and restarts pings', async () => {
  const ok = madeUpClient(false, { pingInterval: 6 });
  ok.client.hear(said('reconnect', { lastMessageSeq: 2 }));
  expect((await ok.client.joined).lastMessageSeq).toBe(2);
  expect([...ok.timers.keys()]).toEqual([6000]);

  const wrong = madeUpClient(false, { pingInterval: 6 });
  wrong.client.hear(said('update', {}));
  expect(await why(wrong.client)).toContain('"update" before it answered the reconnect');
});
