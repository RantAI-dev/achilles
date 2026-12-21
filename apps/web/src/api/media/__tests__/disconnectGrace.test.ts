import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { createDisconnectGrace, DISCONNECT_GRACE_MS } from '../disconnectGrace';
import type { MediaParticipantState } from '../mediaSession';

function person(identity: string, extra: Partial<MediaParticipantState> = {}): MediaParticipantState {
  return {
    identity,
    userId: `user-${identity}`,
    isLocal: false,
    micOn: true,
    cameraOn: true,
    screenSharing: true,
    screenShareAudioOn: true,
    isSpeaking: true,
    handRaised: true,
    ...extra,
  };
}

describe('createDisconnectGrace', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('holds the last known person as a lost placeholder with no live media', () => {
    const grace = createDisconnectGrace(() => {});
    grace.remember(person('ana'));
    expect(grace.hold('ana')).toBe(true);
    expect(grace.list()).toEqual([
      {
        identity: 'ana',
        userId: 'user-ana',
        isLocal: false,
        micOn: false,
        cameraOn: false,
        screenSharing: false,
        screenShareAudioOn: false,
        isSpeaking: false,
        handRaised: false,
        connectionQuality: 'lost',
      },
    ]);
    expect(grace.has('ana')).toBe(true);
  });

  it('holds nothing for a person who was never remembered', () => {
    const grace = createDisconnectGrace(() => {});
    expect(grace.hold('ghost')).toBe(false);
    expect(grace.list()).toEqual([]);
  });

  it('expires the placeholder exactly at the grace window and reports it once', () => {
    const onExpire = mock((_identity: string) => {});
    const grace = createDisconnectGrace(onExpire);
    grace.remember(person('ana'));
    grace.hold('ana');
    jest.advanceTimersByTime(DISCONNECT_GRACE_MS - 1);
    expect(grace.has('ana')).toBe(true);
    expect(onExpire).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(grace.has('ana')).toBe(false);
    expect(grace.list()).toEqual([]);
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(onExpire).toHaveBeenCalledWith('ana');
  });

  it('cancels the expiry when the person is released inside the window', () => {
    const onExpire = mock((_identity: string) => {});
    const grace = createDisconnectGrace(onExpire);
    grace.remember(person('ana'));
    grace.hold('ana');
    grace.release('ana');
    expect(grace.list()).toEqual([]);
    jest.advanceTimersByTime(DISCONNECT_GRACE_MS * 2);
    expect(onExpire).not.toHaveBeenCalled();
  });

  it('releases a held placeholder by user id when the person rejoins under that user', () => {
    const grace = createDisconnectGrace(() => {});
    grace.remember(person('ana'));
    grace.remember(person('budi'));
    grace.hold('ana');
    grace.hold('budi');
    grace.releaseForUser('user-ana');
    expect(grace.has('ana')).toBe(false);
    expect(grace.has('budi')).toBe(true);
    expect(grace.list().map((p) => p.identity)).toEqual(['budi']);
  });

  it('keeps placeholders in the order people dropped', () => {
    const grace = createDisconnectGrace(() => {});
    grace.remember(person('ana'));
    grace.remember(person('budi'));
    grace.hold('budi');
    grace.hold('ana');
    expect(grace.list().map((p) => p.identity)).toEqual(['budi', 'ana']);
  });

  it('can hold the same person again after a rejoin and a second drop', () => {
    const grace = createDisconnectGrace(() => {});
    grace.remember(person('ana'));
    grace.hold('ana');
    grace.release('ana');
    grace.remember(person('ana', { micOn: false }));
    expect(grace.hold('ana')).toBe(true);
    expect(grace.list()).toHaveLength(1);
    expect(grace.list()[0].micOn).toBe(false);
  });

  it('clearAll drops every placeholder and timer without reporting expiries', () => {
    const onExpire = mock((_identity: string) => {});
    const grace = createDisconnectGrace(onExpire);
    grace.remember(person('ana'));
    grace.remember(person('budi'));
    grace.hold('ana');
    grace.hold('budi');
    grace.clearAll();
    expect(grace.list()).toEqual([]);
    jest.advanceTimersByTime(DISCONNECT_GRACE_MS * 2);
    expect(onExpire).not.toHaveBeenCalled();
    expect(grace.hold('ana')).toBe(false);
  });
});
