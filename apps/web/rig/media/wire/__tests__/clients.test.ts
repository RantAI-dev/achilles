import { expect, test } from 'bun:test';
import type { RigEvent } from '../../types.ts';
import { openClients } from '../clients.ts';
import { SignalRequest } from '../messages.ts';
import { OFFER, said } from './made.ts';

/** Everyone without a browser, on sockets that only remember. */
function madeUpClients() {
  const events: RigEvent[] = [];
  const sent: (string | undefined)[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    onmessage: (_: { data: ArrayBuffer | string }) => {},
    onclose: (_: { code: number; reason: string }) => {},
    send: (bytes: Uint8Array) => void sent.push(SignalRequest.fromBinary(bytes).message.case),
    close: (code: number) => socket.onclose({ code, reason: '' }),
  };
  const call = openClients('http://10.0.0.1:7880/', (event) => void events.push(event), () => socket as unknown as WebSocket);
  const hears = (frame: Uint8Array | string) => socket.onmessage({ data: typeof frame === 'string' ? frame : new Uint8Array(frame).buffer });
  const names = () => events.map((e) => (e.k === 'state' ? e.name : e.k));
  const join = (holdsAnswers?: boolean) => call('dan', { do: 'join', with: { address: 'older', token: 'x', holdsAnswers } });
  return { call, hears, sent, names, join };
}

test('an offer is answered at once, or when the case says so', async () => {
  for (const holds of [undefined, true]) {
    const { call, hears, sent, join } = madeUpClients();
    const joined = join(holds);
    hears(said('join', { pingInterval: 0 }));
    await joined;
    hears(said('offer', { type: 'offer', sdp: OFFER, id: 1 }));
    expect(sent).toEqual(holds ? [] : ['answer']);
    await call('dan', { do: 'answers', with: { on: true } });
    expect(sent).toEqual(['answer']);
    await call('dan', { do: 'leave', with: {} });
    expect(sent).toEqual(['answer', 'leave']);
  }
});

test('a frame of text is read, and one that is no message ends the join with its reason', async () => {
  const text = madeUpClients();
  const joined = text.join();
  text.hears('{"join":{"pingTimeout":15}}');
  expect(((await joined) as { pingTimeout: number }).pingTimeout).toBe(15);
  await text.call('dan', { do: 'leave', with: {} });
  for (const frame of ['hush', new Uint8Array([255, 255, 255])]) {
    const { join, hears, names, call } = madeUpClients();
    const refused = join().catch((error: Error) => error.message);
    hears(frame);
    expect(String(await refused)).toContain('no message');
    expect(names()).toEqual(['signal.unreadable']);
    await call('dan', { do: 'leave', with: {} });
  }
});
