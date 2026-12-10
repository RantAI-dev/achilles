import { describe, expect, it } from 'bun:test';
import { createPresenceHints, PRESENCE_TTL_MS } from '../roomPresence';

describe('createPresenceHints', () => {
  it('shows a joined participant on read', () => {
    let now = 1000;
    const hints = createPresenceHints({ now: () => now });
    hints.recordJoined('guest-1', 'user-1');
    expect(hints.liveAnnounced()).toEqual([{ identity: 'guest-1', userId: 'user-1', at: 1000 }]);
    expect(hints.hasLeft('guest-1')).toBe(false);
  });

  it('expires entries older than the ttl', () => {
    let now = 1000;
    const hints = createPresenceHints({ now: () => now, ttlMs: 6000 });
    hints.recordJoined('guest-1', 'user-1');
    hints.recordLeft('guest-2');
    now = 1000 + PRESENCE_TTL_MS - 1;
    expect(hints.liveAnnounced()).toHaveLength(1);
    expect(hints.hasLeft('guest-2')).toBe(true);
    now = 1000 + PRESENCE_TTL_MS;
    expect(hints.liveAnnounced()).toEqual([]);
    expect(hints.hasLeft('guest-2')).toBe(false);
  });

  it('left clears announced and joined clears left', () => {
    const hints = createPresenceHints({ now: () => 1000 });
    hints.recordJoined('guest-1', 'user-1');
    hints.recordLeft('guest-1');
    expect(hints.liveAnnounced()).toEqual([]);
    expect(hints.hasLeft('guest-1')).toBe(true);
    hints.recordJoined('guest-1', 'user-1');
    expect(hints.hasLeft('guest-1')).toBe(false);
    expect(hints.liveAnnounced()).toHaveLength(1);
  });

  it('forget clears announced only when asked, and both by default', () => {
    const hints = createPresenceHints({ now: () => 1000 });
    hints.recordJoined('guest-1', 'user-1');
    hints.forgetAnnounced('guest-1');
    expect(hints.liveAnnounced()).toEqual([]);

    hints.recordLeft('guest-1');
    hints.forgetAnnounced('guest-1');
    expect(hints.hasLeft('guest-1')).toBe(true);

    hints.forget('guest-1');
    expect(hints.hasLeft('guest-1')).toBe(false);
  });
});
