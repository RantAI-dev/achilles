// Web calls acceptance, written by the lead before the build: call buttons show on DMs, ext_dms and
// groups, in-org or external, and hide on an archived group, by one rule (`canOfferCall`).
import { describe, expect, it } from 'bun:test';
import { type CallableConversation, canOfferCall } from '../callAvailability';

const conv = (over: Partial<CallableConversation>): CallableConversation => ({
  kind: 'dm',
  isExternal: false,
  archivedAt: null,
  ...over,
});

describe('canOfferCall', () => {
  it('offers calls on an in-org DM and an in-org group', () => {
    expect(canOfferCall(conv({ kind: 'dm' }))).toBe(true);
    expect(canOfferCall(conv({ kind: 'channel' }))).toBe(true);
  });

  it('offers calls on an ext_dm and on an external group', () => {
    expect(canOfferCall(conv({ kind: 'ext_dm', isExternal: true }))).toBe(true);
    expect(canOfferCall(conv({ kind: 'channel', isExternal: true }))).toBe(true);
  });

  it('hides calls on an archived group, in-org or external', () => {
    expect(canOfferCall(conv({ kind: 'channel', archivedAt: '2026-12-01T09:00:00.000Z' }))).toBe(false);
    expect(canOfferCall(conv({ kind: 'channel', isExternal: true, archivedAt: '2026-12-01T09:00:00.000Z' }))).toBe(false);
  });
});
