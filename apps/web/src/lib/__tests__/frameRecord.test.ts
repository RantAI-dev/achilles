import { describe, expect, it } from 'bun:test';
import { asRecord } from '../frameRecord';

describe('asRecord', () => {
  it('returns plain objects unchanged', () => {
    const value = { type: 'event', nested: { ok: true } };
    expect(asRecord(value)).toBe(value);
    expect(asRecord({})).toEqual({});
  });

  it('returns null for null and non-objects', () => {
    expect(asRecord(null)).toBeNull();
    expect(asRecord(undefined)).toBeNull();
    expect(asRecord('event')).toBeNull();
    expect(asRecord(7)).toBeNull();
    expect(asRecord(true)).toBeNull();
    expect(asRecord(() => null)).toBeNull();
  });

  it('returns null for arrays', () => {
    expect(asRecord([])).toBeNull();
    expect(asRecord([{ type: 'event' }])).toBeNull();
  });
});
