import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import type { PendingMessage } from '../state/messageLog';
import {
  BUBBLE_ENTER_MS,
  forgetSettledPending,
  handOffMatchingPending,
  handOffPendingEnter,
  markPendingEntered,
  pendingEnterElapsed,
} from '../state/pendingEnter';

function sending(key: string, body: string): PendingMessage {
  return { key, body, attachmentIds: [], status: 'sending', retryable: true };
}

let now = 1_000;
const clock = spyOn(performance, 'now').mockImplementation(() => now);
afterEach(() => {
  now += 10_000;
});
afterAll(() => clock.mockRestore());

describe('pending to sent enter hand-off', () => {
  test('the sent bubble carries on from where the pending bubble is', () => {
    markPendingEntered('c-1', 'k-1');
    now += 60;
    handOffPendingEnter('c-1', 'k-1', 'm-1');
    expect(pendingEnterElapsed('m-1')).toBe(60);
  });

  test('a send that settled before its pending bubble painted plays the whole animation', () => {
    handOffPendingEnter('c-1', 'k-2', 'm-2');
    expect(pendingEnterElapsed('m-2')).toBe(0);
  });

  test('nothing animates once the pending animation has finished', () => {
    markPendingEntered('c-1', 'k-3');
    now += BUBBLE_ENTER_MS + 1;
    handOffPendingEnter('c-1', 'k-3', 'm-3');
    expect(pendingEnterElapsed('m-3')).toBeNull();
  });

  test('a message that never had a pending bubble does not animate', () => {
    clock.mockClear();
    expect(pendingEnterElapsed('m-unknown')).toBeNull();
    expect(clock).toHaveBeenCalled();
  });

  test('two identical sends in flight each hand off from their own pending bubble', () => {
    markPendingEntered('c-2', 'k-a');
    now += 50;
    markPendingEntered('c-2', 'k-b');
    now += 20;
    const pending = [sending('k-a', 'ok'), sending('k-b', 'ok')];
    handOffMatchingPending('c-2', pending, { id: 'm-a', body: 'ok' });
    handOffMatchingPending('c-2', pending, { id: 'm-b', body: 'ok' });
    expect(pendingEnterElapsed('m-a')).toBe(70);
    expect(pendingEnterElapsed('m-b')).toBe(20);
  });

  test('a dropped send forgets when its bubble appeared', () => {
    markPendingEntered('c-3', 'k-x');
    now += 100;
    forgetSettledPending('c-3', []);
    handOffPendingEnter('c-3', 'k-x', 'm-x');
    expect(pendingEnterElapsed('m-x')).toBe(0);
  });
});
