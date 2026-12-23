import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { parseExpiryMs, useMediaRenewal, type MediaFailure, type MediaSource } from '../useMediaRenewal';

afterEach(cleanup);

const source = (src: string, released: string[]): MediaSource => ({
  src,
  expiresAtMs: Number.POSITIVE_INFINITY,
  revoke: () => released.push(src),
});

function setup(mediaKey: string | null) {
  const released: string[] = [];
  const failures: MediaFailure[] = [];
  const signals: AbortSignal[] = [];
  let count = 0;
  const hook = renderHook(
    (key: string | null) =>
      useMediaRenewal({
        mediaKey: key,
        renew: (signal) => {
          signals.push(signal);
          count += 1;
          return Promise.resolve(source(`src-${count}`, released));
        },
        onFailure: (failure) => failures.push(failure),
        onRecovered: () => {},
      }),
    { initialProps: mediaKey }
  );
  return { hook, released, failures, signals };
}

describe('useMediaRenewal', () => {
  it('asks for nothing without a media key', () => {
    const { hook, signals } = setup(null);
    act(() => hook.result.current.mediaProps.onError());
    expect(signals).toHaveLength(0);
    expect(hook.result.current.src).toBeUndefined();
  });

  it('renews twice in a row, then reports the link as used up', async () => {
    const { hook, failures } = setup('a');
    await waitFor(() => expect(hook.result.current.src).toBe('src-1'));
    for (const next of ['src-2', 'src-3']) {
      await act(async () => hook.result.current.mediaProps.onError());
      expect(hook.result.current.src).toBe(next);
    }
    act(() => hook.result.current.mediaProps.onError());
    expect(failures).toEqual([{ reason: 'exhausted', hasLoaded: false }]);
  });

  it('releases every source and aborts on unmount', async () => {
    const { hook, released, signals } = setup('a');
    await waitFor(() => expect(hook.result.current.src).toBe('src-1'));
    hook.unmount();
    expect(released).toEqual(['src-1']);
    expect(signals[0]!.aborted).toBe(true);
  });

  it('reads an unparseable expiry as never expiring', () => {
    expect(parseExpiryMs('soon')).toBe(Number.POSITIVE_INFINITY);
    expect(parseExpiryMs('2026-11-11T08:30:00.000Z')).toBe(Date.UTC(2026, 10, 11, 8, 30));
  });
});
