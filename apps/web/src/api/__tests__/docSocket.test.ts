import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { openDocSocket } from '../docSocket';
import { FakeWebSocket, fakeWebSocketClass as fakeClass } from './fakeWebSocket';

const origWebSocket = globalThis.WebSocket;

beforeEach(() => {
  FakeWebSocket.instances = [];
  FakeWebSocket.throwOnConstruct = false;
});

afterEach(() => {
  globalThis.WebSocket = origWebSocket;
});

describe('openDocSocket', () => {
  test('opens the given class with arraybuffer frames and delivers open, message and close once', () => {
    const socket = openDocSocket('wss://app.example.com/v1/crdt/plan/ws', fakeClass);
    const ws = FakeWebSocket.instances[0];
    expect(ws.url).toBe('wss://app.example.com/v1/crdt/plan/ws');
    expect(ws.binaryType).toBe('arraybuffer');

    const events: string[] = [];
    const received: Uint8Array[] = [];
    const closes: number[] = [];
    socket.onOpen = () => events.push('open');
    socket.onMessage = (data) => received.push(new Uint8Array(data));
    socket.onClose = (code) => closes.push(code);

    ws.emitOpen();
    expect(events).toEqual(['open']);
    socket.send('{"type":"auth"}');
    socket.send(Uint8Array.of(1, 2, 3));
    expect(ws.sent).toEqual(['{"type":"auth"}', Uint8Array.of(1, 2, 3)]);

    ws.emitMessage(Uint8Array.of(9, 8).buffer as ArrayBuffer);
    expect(received).toEqual([Uint8Array.of(9, 8)]);

    ws.emitClose(4409);
    ws.emitClose(1006);
    expect(closes).toEqual([4409]);
  });

  test('uses the browser WebSocket when no class is given', () => {
    globalThis.WebSocket = fakeClass;
    openDocSocket('wss://app.example.com/v1/crdt/plan/ws');
    expect(FakeWebSocket.instances.map((ws) => ws.url)).toEqual(['wss://app.example.com/v1/crdt/plan/ws']);
  });

  test('reports an abnormal close once when the constructor throws', async () => {
    FakeWebSocket.throwOnConstruct = true;
    const closes: number[] = [];
    const socket = openDocSocket('wss://app.example.com/v1/crdt/plan/ws', fakeClass);
    socket.onClose = (code) => closes.push(code);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(closes).toEqual([1006]);
  });
});
