import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { createConnectionQualityTracker, isRecorderParticipant } from '../connectionQuality';

describe('createConnectionQualityTracker', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('shows poor only after it held for 3 s', () => {
    const tracker = createConnectionQualityTracker(() => {});
    tracker.observe('ana', 'poor');
    expect(tracker.get('ana')).toBeUndefined();
    jest.advanceTimersByTime(2999);
    expect(tracker.get('ana')).toBeUndefined();
    jest.advanceTimersByTime(1);
    expect(tracker.get('ana')).toBe('poor');
  });

  it('never shows a poor burst shorter than 3 s', () => {
    const tracker = createConnectionQualityTracker(() => {});
    tracker.observe('ana', 'poor');
    jest.advanceTimersByTime(2000);
    tracker.observe('ana', 'good');
    jest.advanceTimersByTime(10000);
    expect(tracker.get('ana')).toBeUndefined();
  });

  it('shows lost at once, and poor after lost downgrades it at once', () => {
    const tracker = createConnectionQualityTracker(() => {});
    tracker.observe('ana', 'lost');
    expect(tracker.get('ana')).toBe('lost');
    tracker.observe('ana', 'poor');
    expect(tracker.get('ana')).toBe('poor');
    jest.advanceTimersByTime(10000);
    expect(tracker.get('ana')).toBe('poor');
  });

  it('upgrades a shown poor to lost at once', () => {
    const tracker = createConnectionQualityTracker(() => {});
    tracker.observe('ana', 'poor');
    jest.advanceTimersByTime(3000);
    expect(tracker.get('ana')).toBe('poor');
    tracker.observe('ana', 'lost');
    expect(tracker.get('ana')).toBe('lost');
  });

  it('clears the mark after 5 s of good, not before', () => {
    const tracker = createConnectionQualityTracker(() => {});
    tracker.observe('ana', 'lost');
    tracker.observe('ana', 'good');
    jest.advanceTimersByTime(4999);
    expect(tracker.get('ana')).toBe('lost');
    jest.advanceTimersByTime(1);
    expect(tracker.get('ana')).toBeUndefined();
  });

  it('does not restart the clear timer on repeated good reports', () => {
    const tracker = createConnectionQualityTracker(() => {});
    tracker.observe('ana', 'poor');
    jest.advanceTimersByTime(3000);
    tracker.observe('ana', 'excellent');
    jest.advanceTimersByTime(4000);
    tracker.observe('ana', 'excellent');
    jest.advanceTimersByTime(1000);
    expect(tracker.get('ana')).toBeUndefined();
  });

  it('does not restart the poor timer on repeated poor reports', () => {
    const tracker = createConnectionQualityTracker(() => {});
    tracker.observe('ana', 'poor');
    jest.advanceTimersByTime(2000);
    tracker.observe('ana', 'poor');
    jest.advanceTimersByTime(1000);
    expect(tracker.get('ana')).toBe('poor');
  });

  it('shows poor at once when poor returns during the clear hold after lost', () => {
    const tracker = createConnectionQualityTracker(() => {});
    tracker.observe('ana', 'lost');
    tracker.observe('ana', 'good');
    jest.advanceTimersByTime(3000);
    tracker.observe('ana', 'poor');
    expect(tracker.get('ana')).toBe('poor');
    jest.advanceTimersByTime(10000);
    // The poor report cancelled the pending clear, so the poor mark stays.
    expect(tracker.get('ana')).toBe('poor');
  });

  it('treats unknown as a break in a poor streak, without clearing a shown mark', () => {
    const tracker = createConnectionQualityTracker(() => {});
    tracker.observe('ana', 'poor');
    jest.advanceTimersByTime(2000);
    tracker.observe('ana', 'unknown');
    jest.advanceTimersByTime(5000);
    expect(tracker.get('ana')).toBeUndefined();

    tracker.observe('ana', 'lost');
    tracker.observe('ana', 'unknown');
    jest.advanceTimersByTime(10000);
    expect(tracker.get('ana')).toBe('lost');
  });

  it('ignores recorder participants fed through observeParticipant', () => {
    const tracker = createConnectionQualityTracker(() => {});
    tracker.observeParticipant('lost', { identity: 'ana', kind: 0 });
    expect(tracker.get('ana')).toBe('lost');
    tracker.observeParticipant('lost', { identity: 'rec', kind: 2 });
    tracker.observeParticipant('lost', { identity: 'EG_x', kind: 0 });
    tracker.observeParticipant('lost', { identity: 'hid', hidden: true, kind: 0 });
    tracker.observeParticipant('lost', { identity: 'perm-hid', permissions: { hidden: true } });
    tracker.observeParticipant('lost', { identity: 'perm-rec', permissions: { recorder: true } });
    jest.advanceTimersByTime(10000);
    expect(tracker.get('rec')).toBeUndefined();
    expect(tracker.get('EG_x')).toBeUndefined();
    expect(tracker.get('hid')).toBeUndefined();
    expect(tracker.get('perm-hid')).toBeUndefined();
    expect(tracker.get('perm-rec')).toBeUndefined();
  });

  it('ignores reports flagged as ignored, as recorders are', () => {
    const tracker = createConnectionQualityTracker(() => {});
    tracker.observe('EG_rec', 'lost', true);
    tracker.observe('EG_rec', 'poor', true);
    jest.advanceTimersByTime(10000);
    expect(tracker.get('EG_rec')).toBeUndefined();
  });

  it('ends the timers when a person leaves, so nothing resurfaces later', () => {
    const onChange = mock(() => {});
    const tracker = createConnectionQualityTracker(onChange);
    tracker.observe('ana', 'poor');
    tracker.clear('ana');
    jest.advanceTimersByTime(10000);
    expect(tracker.get('ana')).toBeUndefined();
    expect(onChange).not.toHaveBeenCalled();

    tracker.observe('ana', 'lost');
    expect(tracker.get('ana')).toBe('lost');
    onChange.mockClear();
    tracker.clear('ana');
    expect(tracker.get('ana')).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(10000);
    expect(tracker.get('ana')).toBeUndefined();
  });

  it('clearAll drops every mark and timer, as on disconnect and reconnect', () => {
    const tracker = createConnectionQualityTracker(() => {});
    tracker.observe('ana', 'lost');
    tracker.observe('budi', 'poor');
    tracker.clearAll();
    expect(tracker.get('ana')).toBeUndefined();
    expect(tracker.get('budi')).toBeUndefined();
    jest.advanceTimersByTime(10000);
    expect(tracker.get('budi')).toBeUndefined();
  });

  it('calls onChange only when the shown mark actually changes', () => {
    const onChange = mock(() => {});
    const tracker = createConnectionQualityTracker(onChange);
    tracker.observe('ana', 'poor');
    jest.advanceTimersByTime(1000);
    tracker.observe('ana', 'poor');
    expect(onChange).not.toHaveBeenCalled();
    jest.advanceTimersByTime(2000);
    expect(onChange).toHaveBeenCalledTimes(1);
    tracker.observe('ana', 'poor');
    jest.advanceTimersByTime(5000);
    expect(onChange).toHaveBeenCalledTimes(1);
    tracker.observe('ana', 'lost');
    expect(onChange).toHaveBeenCalledTimes(2);
    tracker.observe('ana', 'lost');
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('dispose clears a shown mark and cancels a pending poor timer', () => {
    const onChange = mock(() => {});
    const tracker = createConnectionQualityTracker(onChange);
    tracker.observe('ana', 'lost');
    tracker.observe('budi', 'poor');
    expect(onChange).toHaveBeenCalledTimes(1);
    tracker.dispose();
    expect(tracker.get('ana')).toBeUndefined();
    expect(tracker.get('budi')).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(10000);
    expect(tracker.get('budi')).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('dispose makes later reports and clears no-ops', () => {
    const onChange = mock(() => {});
    const tracker = createConnectionQualityTracker(onChange);
    tracker.dispose();
    tracker.observe('ana', 'lost');
    tracker.observe('ana', 'poor');
    tracker.observeParticipant('lost', { identity: 'ana', kind: 0 });
    tracker.clear('ana');
    tracker.clearAll();
    jest.advanceTimersByTime(10000);
    expect(tracker.get('ana')).toBeUndefined();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps identities apart', () => {
    const tracker = createConnectionQualityTracker(() => {});
    tracker.observe('ana', 'lost');
    tracker.observe('budi', 'poor');
    jest.advanceTimersByTime(3000);
    expect(tracker.get('ana')).toBe('lost');
    expect(tracker.get('budi')).toBe('poor');
    tracker.clear('ana');
    expect(tracker.get('budi')).toBe('poor');
  });
});

describe('isRecorderParticipant', () => {
  it('recognises egress kind, hidden and EG_ identities, and no one else', () => {
    expect(isRecorderParticipant({ identity: 'rec', kind: 2 })).toBe(true);
    expect(isRecorderParticipant({ identity: 'rec', kind: 'EGRESS' })).toBe(true);
    expect(isRecorderParticipant({ identity: 'rec', kind: 7 }, 7)).toBe(true);
    expect(isRecorderParticipant({ identity: 'rec', hidden: true, kind: 0 })).toBe(true);
    expect(isRecorderParticipant({ identity: 'EG_example', kind: 0 })).toBe(true);
    expect(isRecorderParticipant({ identity: 'rec', permissions: { hidden: true } })).toBe(true);
    expect(isRecorderParticipant({ identity: 'rec', permissions: { recorder: true } })).toBe(true);
    expect(isRecorderParticipant({ identity: 'ana', permissions: { hidden: false, recorder: false } })).toBe(false);
    expect(isRecorderParticipant({ identity: 'ana', kind: 0 })).toBe(false);
    expect(isRecorderParticipant({ identity: 'ana' })).toBe(false);
  });
});
