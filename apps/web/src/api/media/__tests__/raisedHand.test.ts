import { describe, expect, it } from 'bun:test';
import { MEDIA_TOPICS } from '../mediaSession';
import { applyHandMessage, resyncRaisedHandsOnReconnect, sendRaisedHand } from '../raisedHand';

const ME = 'alex-morgan';
const OLD = 'guest-1';

interface Sent {
  payload: Uint8Array;
  body: unknown;
  to: string[] | undefined;
  topic: string;
  reliable: boolean;
}

function fakeSender() {
  const sent: Sent[] = [];
  return {
    sent,
    publishData(
      payload: Uint8Array,
      options: { reliable: boolean; topic: string; destinationIdentities?: string[] }
    ): Promise<void> {
      sent.push({
        payload,
        body: JSON.parse(new TextDecoder().decode(payload)) as unknown,
        to: options.destinationIdentities,
        topic: options.topic,
        reliable: options.reliable,
      });
      return Promise.resolve();
    },
  };
}

type FakeSender = ReturnType<typeof fakeSender>;

const encode = (message: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(message));

describe('resyncRaisedHandsOnReconnect', () => {
  it('clears remote hands and announces an own raised hand with the ask, then again', () => {
    const sender = fakeSender();
    const hands = new Set([ME, 'peer-a', 'peer-b']);
    resyncRaisedHandsOnReconnect(sender, ME, hands);
    expect([...hands]).toEqual([ME]);
    expect(sender.sent.map((s) => s.body)).toEqual([{ ask: true, raised: true }, { raised: true }]);
    expect(sender.sent.every((s) => s.topic === MEDIA_TOPICS.hand && s.reliable && s.to === undefined)).toBe(true);
  });

  it('clears every hand and only asks when the own hand is down', () => {
    const sender = fakeSender();
    const hands = new Set(['peer-a', 'peer-b']);
    resyncRaisedHandsOnReconnect(sender, ME, hands);
    expect(hands.size).toBe(0);
    expect(sender.sent.map((s) => s.body)).toEqual([{ ask: true }]);
  });
});

describe('applyHandMessage with an ask that announces a hand', () => {
  it('keeps the hand an asker announces, and stays silent while its own hand is down', () => {
    const sender = fakeSender();
    const hands = new Set([OLD]);
    expect(applyHandMessage(sender, encode({ ask: true, raised: true }), OLD, false, hands)).toBe(true);
    expect(hands.has(OLD)).toBe(true);
    expect(sender.sent).toHaveLength(0);
  });

  it('shows a hand announced with an ask the room had not seen, and answers while its own hand is up', () => {
    const sender = fakeSender();
    const hands = new Set<string>();
    expect(applyHandMessage(sender, encode({ ask: true, raised: true }), OLD, true, hands)).toBe(true);
    expect(hands.has(OLD)).toBe(true);
    expect(sender.sent.map((s) => [s.body, s.to])).toEqual([[{ raised: true }, [OLD]]]);
  });

  it('still takes the hand of a plain asker down, and answers while its own hand is up', () => {
    const sender = fakeSender();
    const hands = new Set([OLD]);
    expect(applyHandMessage(sender, encode({ ask: true }), OLD, true, hands)).toBe(true);
    expect(hands.has(OLD)).toBe(false);
    expect(sender.sent.map((s) => [s.body, s.to])).toEqual([[{ raised: true }, [OLD]]]);
  });
});

// The hand handling of a page from before the reconnect resync, as it was: an ask always
// clears the sender there, so a resync has to survive it in wire order with no hand lost.
function applyOldHandMessage(
  sender: FakeSender,
  payload: Uint8Array,
  from: string,
  ownHandUp: boolean,
  hands: Set<string>
): boolean {
  let message: { ask?: unknown; raised?: unknown } | null;
  try {
    message = JSON.parse(new TextDecoder().decode(payload)) as { ask?: unknown; raised?: unknown } | null;
  } catch {
    return false;
  }
  if (!message || typeof message !== 'object') return false;
  if (message.ask === true) {
    if (ownHandUp) sendRaisedHand(sender, from);
    return hands.delete(from);
  }
  if (typeof message.raised !== 'boolean') return false;
  if (message.raised) hands.add(from);
  else hands.delete(from);
  return true;
}

/** Runs one reconnect resync from the new client (ME) to an older page (OLD), replies back. */
function exchangeAcrossReconnect(params: { clientHands: Set<string>; oldHands: Set<string>; oldHandUp: boolean }) {
  const clientSender = fakeSender();
  const oldSender = fakeSender();
  const { clientHands, oldHands, oldHandUp } = params;
  resyncRaisedHandsOnReconnect(clientSender, ME, clientHands);
  for (const message of clientSender.sent) {
    applyOldHandMessage(oldSender, message.payload, ME, oldHandUp, oldHands);
  }
  for (const reply of oldSender.sent) {
    applyHandMessage(clientSender, reply.payload, OLD, clientHands.has(ME), clientHands);
  }
  return { clientSender, oldSender, clientHands, oldHands };
}

describe('a reconnect resync against an older page', () => {
  it('leaves an own raised hand up on the older page and brings its hand back', () => {
    const { clientSender, oldSender, clientHands, oldHands } = exchangeAcrossReconnect({
      clientHands: new Set([ME, OLD]),
      oldHands: new Set([ME, OLD]),
      oldHandUp: true,
    });
    expect(clientSender.sent.map((s) => s.body)).toEqual([{ ask: true, raised: true }, { raised: true }]);
    expect(oldSender.sent.map((s) => [s.body, s.to])).toEqual([[{ raised: true }, [ME]]]);
    expect(oldHands.has(ME)).toBe(true);
    expect([...clientHands].sort()).toEqual([ME, OLD]);
  });

  it('leaves an own raised hand up on an older page whose own hand is down', () => {
    const { oldSender, clientHands, oldHands } = exchangeAcrossReconnect({
      clientHands: new Set([ME]),
      oldHands: new Set([ME]),
      oldHandUp: false,
    });
    expect(oldSender.sent).toHaveLength(0);
    expect(oldHands.has(ME)).toBe(true);
    expect([...clientHands]).toEqual([ME]);
  });

  it('clears a stale own hand on the older page and brings its raised hand back', () => {
    const { clientSender, oldSender, clientHands, oldHands } = exchangeAcrossReconnect({
      clientHands: new Set<string>(),
      oldHands: new Set([ME, OLD]),
      oldHandUp: true,
    });
    expect(clientSender.sent.map((s) => s.body)).toEqual([{ ask: true }]);
    expect(oldSender.sent.map((s) => s.body)).toEqual([{ raised: true }]);
    expect(oldHands.has(ME)).toBe(false);
    expect([...clientHands]).toEqual([OLD]);
  });

  it('clears a stale own hand on an older page whose own hand is down', () => {
    const { oldSender, clientHands, oldHands } = exchangeAcrossReconnect({
      clientHands: new Set<string>(),
      oldHands: new Set([ME]),
      oldHandUp: false,
    });
    expect(oldSender.sent).toHaveLength(0);
    expect(oldHands.size).toBe(0);
    expect(clientHands.size).toBe(0);
  });
});
