// The object URL a room media download creates is held as soon as it is created, so a consumer that
// unmounts before the download resolves cannot leak an unregistered, unrevocable URL.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup } from '@testing-library/react';
import type { QueryClient } from '@tanstack/react-query';
import { useRoomMediaUrl } from './useRoomMedia';
import { useCalendarQueryClient } from './calendarKeys';
import { resetObjectUrlRefCounts } from './objectUrls';
import { DEMO_ROOM_A_ID, renderOnDemo, stubMediaBrowser } from '../../components/rooms/__tests__/demoRoomHarness';

const COVER_ID = '50462df5-f23f-5970-98b9-0044a184f844';

const created: string[] = [];
const revoked: string[] = [];
const realCreate = URL.createObjectURL;
const realRevoke = URL.revokeObjectURL;
let restoreMedia: () => void = () => {};

let seenClient: QueryClient | null = null;

function Consumer() {
  seenClient = useCalendarQueryClient();
  useRoomMediaUrl(DEMO_ROOM_A_ID, { id: COVER_ID, contentType: 'image/webp' });
  return null;
}

function cachedUrl(client: QueryClient): unknown {
  const query = client.getQueryCache().findAll().find((q) => JSON.stringify(q.queryKey).includes(COVER_ID));
  return query?.state.data;
}

beforeEach(() => {
  created.length = 0;
  revoked.length = 0;
  restoreMedia = stubMediaBrowser();
  let n = 0;
  URL.createObjectURL = (() => {
    n += 1;
    const url = `blob:room-media-url-${n}`;
    created.push(url);
    return url;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    revoked.push(url);
  }) as typeof URL.revokeObjectURL;
});

afterEach(() => {
  cleanup();
  resetObjectUrlRefCounts();
  restoreMedia();
  URL.createObjectURL = realCreate;
  URL.revokeObjectURL = realRevoke;
});

describe('useRoomMediaUrl object URL lifetime', () => {
  it('revokes a download-created URL on reset even when the consumer unmounted first', async () => {
    const { unmount } = renderOnDemo(<Consumer />);
    unmount();

    // Let the in-flight download resolve and create its object URL after the unmount.
    for (let i = 0; i < 100 && created.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(created).toHaveLength(1);

    resetObjectUrlRefCounts();
    expect(revoked).toEqual(created);
  });

  it('revokes a download-created URL when the grace ends with no view holding it, without a reset', async () => {
    const graceTimers: (() => void)[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      // The 240 s object URL grace is run by hand below; every other timer keeps working.
      if (ms === 240_000) {
        graceTimers.push(fn);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout;
    try {
      const { unmount } = renderOnDemo(<Consumer />);
      unmount();
      for (let i = 0; i < 100 && created.length === 0; i++) {
        await new Promise((r) => realSetTimeout(r, 10));
      }
      expect(created).toHaveLength(1);
      expect(revoked).toEqual([]);
      expect(graceTimers).toHaveLength(1);
      graceTimers[0]();
      expect(revoked).toEqual(created);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  it('keeps a newer URL in the cache when the grace of the URL it replaced ends', async () => {
    const graceTimers: (() => void)[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      if (ms === 240_000) {
        graceTimers.push(fn);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout;
    try {
      renderOnDemo(<Consumer />);
      for (let i = 0; i < 100 && created.length === 0; i++) {
        await new Promise((r) => realSetTimeout(r, 10));
      }
      const client = seenClient!;
      await client.refetchQueries({ predicate: (q) => JSON.stringify(q.queryKey).includes(COVER_ID) });
      // Let the view commit the new URL, so its effect holds the new URL and lets go of the old one.
      await act(async () => {
        for (let i = 0; i < 100 && cachedUrl(client) !== created[1]; i++) {
          await new Promise((r) => realSetTimeout(r, 10));
        }
        // The query notifies its observers on a later tick than the cache write.
        await new Promise((r) => realSetTimeout(r, 30));
      });
      expect(created).toHaveLength(2);
      expect(cachedUrl(client)).toBe(created[1]);

      // The first URL's grace ends; a timer whose URL is still held does nothing.
      for (const fire of graceTimers) fire();
      expect(revoked).toEqual([created[0]]);
      expect(cachedUrl(client)).toBe(created[1]);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });
});
