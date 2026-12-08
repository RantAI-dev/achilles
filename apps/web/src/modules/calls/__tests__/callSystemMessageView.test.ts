import { describe, expect, it } from 'bun:test';
import { callSystemMessageView } from '../callSystemMessageView';

describe('callSystemMessageView', () => {
  it('labels an answered call with its duration from answer to end', () => {
    expect(callSystemMessageView({ type: 'call_ended', mediaKind: 'audio', durationSeconds: 724 })).toEqual({
      label: 'Call ended · 12:04',
      media: 'audio',
    });
  });

  it('keeps the same label for a video call and marks it as video', () => {
    expect(callSystemMessageView({ type: 'call_ended', mediaKind: 'video', durationSeconds: 724 })).toEqual({
      label: 'Call ended · 12:04',
      media: 'video',
    });
  });

  it('shows hours from one hour up and drops the duration when the payload has none', () => {
    expect(callSystemMessageView({ type: 'call_ended', mediaKind: 'audio', durationSeconds: 3723 })?.label).toBe(
      'Call ended · 1:02:03'
    );
    expect(callSystemMessageView({ type: 'call_ended', mediaKind: 'audio', durationSeconds: null })?.label).toBe(
      'Call ended'
    );
    expect(callSystemMessageView({ type: 'call_ended' })?.label).toBe('Call ended');
  });

  it('names a missed call by its media kind', () => {
    expect(callSystemMessageView({ type: 'call_missed', mediaKind: 'audio' })).toEqual({
      label: 'Missed call',
      media: 'audio',
    });
    expect(callSystemMessageView({ type: 'call_missed', mediaKind: 'video' })).toEqual({
      label: 'Missed video call',
      media: 'video',
    });
    expect(callSystemMessageView({ type: 'call_missed' })?.label).toBe('Missed call');
  });

  it('returns null for other system types and for a missing payload', () => {
    expect(callSystemMessageView({ type: 'member_left' })).toBeNull();
    expect(callSystemMessageView({ type: 'members_added' })).toBeNull();
    expect(callSystemMessageView(null)).toBeNull();
    expect(callSystemMessageView(undefined)).toBeNull();
  });
});
