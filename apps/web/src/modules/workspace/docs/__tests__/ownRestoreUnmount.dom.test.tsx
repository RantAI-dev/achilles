// A restore still waiting for the document client when the screen goes away opens no session: the
// next person may be signed in by then, and a session for the one before would delete their text.
import '@testing-library/react';
import { afterEach, describe, expect, it } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { ApiConfig } from '../../../../api/config';
import { createAppRuntime, type DocSyncModule } from '../../../../api/runtime';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { ME } from '../../../../auth/__tests__/fakeServer';
import { Harness } from '../../../../lib/docSync/__tests__/support/harness';
import { createDocSessions } from '../../../../lib/docSync/sessions';
import { createUnsentTextStore } from '../../../../lib/docSync/unsentText';
import { AchillesProvider } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { useOwnRestore } from '../docSessions';

const API: ApiConfig = { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const run of cleanups.splice(0)) run();
  resetAllStores();
  sessionStorage.clear();
});

describe('a restore whose document client arrives after the screen has gone', () => {
  it('opens nothing, and leaves the next person\'s stored text alone', async () => {
    const h = new Harness();
    const tab = h.tab(ME.user.id);
    const opened: string[] = [];
    const module: DocSyncModule = {
      createDocSessions: () => {
        const made = createDocSessions({ ...tab.deps, unsentText: createUnsentTextStore(sessionStorage) });
        cleanups.push(made.destroyAll);
        const { open } = made;
        made.open = (...args) => {
          opened.push(args[0]);
          return open(...args);
        };
        return made;
      },
    };
    let arrive!: () => void;
    const runtime = createAppRuntime(API, null, {
      fetch: async () => new Response(null, { status: 204 }),
      importDocSync: () => new Promise((resolve) => (arrive = () => resolve(module))),
    });
    const source = runtime.createDataSource(ME);
    const { result, unmount } = renderHook(() => useOwnRestore({ id: 'asset-1', title: 'Weekly plan' }, true), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <RuntimeProvider runtime={runtime}>
          <AchillesProvider dataSource={source}>{children}</AchillesProvider>
        </RuntimeProvider>
      ),
    });
    const restore = result.current;
    act(() => restore.onRestoreStarted!());
    const loading = runtime.loadDocSessions();
    unmount();
    createUnsentTextStore(sessionStorage).save({
      userId: 'grace',
      assetId: 'asset-2',
      title: 'Budget notes',
      blocks: [{ type: 'paragraph' }],
      savedAt: 1,
    });
    await act(async () => {
      arrive();
      await loading;
    });
    act(() => restore.onRestoreSettled!({ kind: 'failed' }));
    await act(async () => {});
    expect(opened).toEqual([]);
    expect(createUnsentTextStore(sessionStorage).list('grace').length).toBe(1);
  });
});
