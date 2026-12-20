// The list-refresh delay for one revocation frame: a frame naming one asset spreads over
// 0–250 ms (one person lost one grant); every frame that can reach many people — a Space
// frame, a bare hint, a broad-flagged frame, a trash — spreads over 0–2 s, so a bulk
// removal does not make a whole team re-read its lists at once.
import { describe, expect, it } from 'bun:test';
import { ASSET_FRAME_MAX_DELAY_MS, BROAD_FRAME_MAX_DELAY_MS } from '../useAssetRecheck';
import { listRefreshDelayMs } from '../../useAccessRevokedLists';

function frame(type: string, data: Record<string, unknown>) {
  return {
    type: 'event',
    event: {
      id: `evt-${type}`,
      type,
      occurredAt: '2026-12-19T08:30:00.000Z',
      tenantId: 'org-1',
      data,
    },
  };
}

describe('listRefreshDelayMs', () => {
  const half = () => 0.5;

  it('spreads a single-asset frame over 0–250 ms', () => {
    expect(listRefreshDelayMs(frame('permission.revoked', { assetId: 'asset-1' }), half)).toBe(
      ASSET_FRAME_MAX_DELAY_MS / 2
    );
  });

  it('spreads Space, bare, broad and trash frames over 0–2 s', () => {
    const broad = BROAD_FRAME_MAX_DELAY_MS / 2;
    expect(listRefreshDelayMs(frame('permission.revoked', { spaceId: 'space-1' }), half)).toBe(broad);
    expect(listRefreshDelayMs(frame('permission.revoked', {}), half)).toBe(broad);
    expect(
      listRefreshDelayMs(frame('permission.revoked', { assetId: 'asset-1', broad: true }), half)
    ).toBe(broad);
    expect(
      listRefreshDelayMs(frame('permission.revoked', { assetId: 'asset-1', spaceId: 'space-1' }), half)
    ).toBe(broad);
    expect(listRefreshDelayMs(frame('asset.trashed', { assetId: 'asset-1' }), half)).toBe(broad);
    expect(listRefreshDelayMs(frame('asset.trashed', {}), half)).toBe(broad);
  });

  it('asks for no refresh when the frame is not an access-loss hint', () => {
    const asks = (f: unknown) => listRefreshDelayMs(f, half) === null;
    expect(asks(frame('message.created', {}))).toBe(true);
    expect(asks(frame('share_link.revoked', { assetId: 'asset-1' }))).toBe(true);
    expect(asks({ type: 'ready' })).toBe(true);
    expect(asks(null)).toBe(true);
    expect(asks('permission.revoked')).toBe(true);
  });

  it('draws inside its window for every frame shape', () => {
    const frames = [
      frame('permission.revoked', { assetId: 'asset-1' }),
      frame('permission.revoked', { spaceId: 'space-1' }),
      frame('permission.revoked', {}),
      frame('asset.trashed', { assetId: 'asset-1' }),
    ];
    for (const draw of [0, 0.25, 0.5, 0.75, 0.999]) {
      for (const f of frames) {
        const delay = listRefreshDelayMs(f, () => draw);
        expect(delay).not.toBeNull();
        expect(delay!).toBeGreaterThanOrEqual(0);
        expect(delay!).toBeLessThanOrEqual(BROAD_FRAME_MAX_DELAY_MS);
      }
      const assetDelay = listRefreshDelayMs(frames[0], () => draw);
      expect(assetDelay!).toBeLessThanOrEqual(ASSET_FRAME_MAX_DELAY_MS);
    }
  });
});
