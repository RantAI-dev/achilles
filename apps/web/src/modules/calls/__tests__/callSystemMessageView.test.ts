import { describe, expect, it } from 'bun:test';
import { callSystemMessageView } from '../callSystemMessageView';

const CALLER = '0193b2c4-0000-7000-8000-00000000a001';
const CALLEE = '0193b2c4-0000-7000-8000-00000000b002';

describe('callSystemMessageView', () => {
  it('labels an answered call with its duration from answer to end', () => {
    expect(
      callSystemMessageView({ type: 'call_ended', actorId: CALLER, mediaKind: 'audio', durationSeconds: 724 }, CALLEE)
    ).toEqual({ label: 'Call ended · 12:04', media: 'audio' });
  });

  it('keeps the same label for a video call and marks it as video', () => {
    expect(
      callSystemMessageView({ type: 'call_ended', actorId: CALLER, mediaKind: 'video', durationSeconds: 724 }, CALLEE)
    ).toEqual({ label: 'Call ended · 12:04', media: 'video' });
  });

  it('shows hours from one hour up and drops the duration when the payload has none', () => {
    expect(
      callSystemMessageView({ type: 'call_ended', actorId: CALLER, mediaKind: 'audio', durationSeconds: 3723 }, CALLEE)?.label
    ).toBe('Call ended · 1:02:03');
    expect(
      callSystemMessageView({ type: 'call_ended', actorId: CALLER, mediaKind: 'audio', durationSeconds: null }, CALLEE)?.label
    ).toBe('Call ended');
    expect(callSystemMessageView({ type: 'call_ended', actorId: CALLER }, CALLEE)?.label).toBe('Call ended');
  });

  it('reads a missed audio call as "No answer" for the caller and "You missed" for anyone else', () => {
    const system = { type: 'call_missed' as const, actorId: CALLER, mediaKind: 'audio' };
    expect(callSystemMessageView(system, CALLER)).toEqual({ label: 'No answer to your audio call', media: 'audio' });
    expect(callSystemMessageView(system, CALLEE)).toEqual({ label: 'You missed an audio call', media: 'audio' });
  });

  it('reads a missed video call as "No answer" for the caller and "You missed" for anyone else', () => {
    const system = { type: 'call_missed' as const, actorId: CALLER, mediaKind: 'video' };
    expect(callSystemMessageView(system, CALLER)).toEqual({ label: 'No answer to your video call', media: 'video' });
    expect(callSystemMessageView(system, CALLEE)).toEqual({ label: 'You missed a video call', media: 'video' });
  });

  it('reads a declined audio call as "declined" for the caller and "You declined" for the callee', () => {
    const system = { type: 'call_declined' as const, actorId: CALLER, mediaKind: 'audio' };
    expect(callSystemMessageView(system, CALLER)).toEqual({ label: 'Audio call declined', media: 'audio' });
    expect(callSystemMessageView(system, CALLEE)).toEqual({ label: 'You declined an audio call', media: 'audio' });
  });

  it('reads a declined video call as "declined" for the caller and "You declined" for the callee', () => {
    const system = { type: 'call_declined' as const, actorId: CALLER, mediaKind: 'video' };
    expect(callSystemMessageView(system, CALLER)).toEqual({ label: 'Video call declined', media: 'video' });
    expect(callSystemMessageView(system, CALLEE)).toEqual({ label: 'You declined a video call', media: 'video' });
  });

  it('treats a missing media kind as audio', () => {
    expect(callSystemMessageView({ type: 'call_missed', actorId: CALLER }, CALLEE)).toEqual({
      label: 'You missed an audio call',
      media: 'audio',
    });
    expect(callSystemMessageView({ type: 'call_declined', actorId: CALLER }, CALLER)?.label).toBe('Audio call declined');
  });

  it('returns null for other system types and for a missing payload', () => {
    expect(callSystemMessageView({ type: 'member_left', actorId: CALLER, userIds: [] }, CALLEE)).toBeNull();
    expect(callSystemMessageView({ type: 'members_added', actorId: CALLER, userIds: [] }, CALLEE)).toBeNull();
    expect(callSystemMessageView(null, CALLEE)).toBeNull();
    expect(callSystemMessageView(undefined, CALLEE)).toBeNull();
  });
});
