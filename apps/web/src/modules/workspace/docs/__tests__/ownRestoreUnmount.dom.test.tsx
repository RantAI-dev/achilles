// A restore still waiting for the document client opens no session once the screen has moved on: the
// person may have changed by then, and a session for the one before would delete stored text.
import '@testing-library/react';
import { afterEach, describe, expect, it } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { ApiConfig } from '../../../../api/config';
import { createAppRuntime, type DocSyncModule } from '../../../../api/runtime';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { createDemoRuntime } from '../../../../demo';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { Harness } from '../../../../lib/docSync/__tests__/support/harness';
import { createDocSessions } from '../../../../lib/docSync/sessions';
import type { RestoreOutcome } from '../../../../lib/docSync/types';
import { createUnsentTextStore } from '../../../../lib/docSync/unsentText';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { JORDAN_ID, resetDemo } from '../../drive/__tests__/demoDriveHarness';
import { useOwnRestore } from '../docSessions';

const DEMO: ApiConfig = { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const run of cleanups.splice(0)) run();
  resetAllStores();
  resetDemo();
  sessionStorage.clear();
});

type Shown = { file: { id: string; title: string } | undefined; live: boolean };
const PLAN: Shown = { file: { id: 'asset-1', title: 'Weekly plan' }, live: true };

/** The hook over a client that arrives when the test says, with another person's text in the store. */
function waiting() {
  const h = new Harness();
  const tab = h.tab('ada');
  const opened: string[] = [];
  const told: [assetId: string, outcome: RestoreOutcome][] = [];
  const module: DocSyncModule = {
    createDocSessions: () => {
      const made = createDocSessions({ ...tab.deps, unsentText: createUnsentTextStore(sessionStorage) });
      cleanups.push(made.destroyAll);
      const { open } = made;
      made.open = (...args) => {
        opened.push(args[1]);
        const doc = open(...args);
        const { restoreSettled } = doc.session;
        doc.session.restoreSettled = (outcome) => {
          told.push([args[1], outcome]);
          restoreSettled(outcome);
        };
        return doc;
      };
      return made;
    },
  };
  let arrive!: () => void;
  const runtime = createAppRuntime(DEMO, createDemoRuntime(), {
    importDocSync: () => new Promise((resolve) => (arrive = () => resolve(module))),
  });
  const view = renderHook(
    ({ file, live }: Shown) => ({ restore: useOwnRestore(file, live), app: useAchilles() }),
    {
      initialProps: PLAN,
      wrapper: ({ children }: { children: ReactNode }) => (
        <RuntimeProvider runtime={runtime}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>{children}</AchillesProvider>
        </RuntimeProvider>
      ),
    },
  );
  const { restore } = view.result.current;
  act(() => restore.onRestoreStarted!());
  const loading = runtime.loadDocSessions();
  createUnsentTextStore(sessionStorage).save({
    userId: 'grace',
    assetId: 'asset-2',
    title: 'Budget notes',
    blocks: [{ type: 'paragraph' }],
    savedAt: 1,
  });
  const arriveNow = () =>
    act(async () => {
      arrive();
      await loading;
    });
  const arriveAndSettle = async () => {
    await arriveNow();
    act(() => restore.onRestoreSettled!({ kind: 'failed' }));
    await act(async () => {});
  };
  return { ...view, restore, opened, told, arrive: arriveNow, arriveAndSettle };
}

type Waiting = ReturnType<typeof waiting>;

const changes: [string, (w: Waiting) => void][] = [
  ['the screen has gone', (w) => w.unmount()],
  ['the document was closed', (w) => w.rerender({ file: undefined, live: false })],
  ['another document is open', (w) => w.rerender({ file: { id: 'asset-3', title: 'Offsite' }, live: true })],
  ['the old screen took over', (w) => w.rerender({ ...PLAN, live: false })],
  ['the demo person changed', (w) => act(() => w.result.current.app.switchCurrentUser(JORDAN_ID))],
  [
    'the document was closed and opened again',
    (w) => {
      w.rerender({ file: undefined, live: false });
      w.rerender(PLAN);
    },
  ],
];

describe('a restore whose document client arrives late', () => {
  it.each(changes)('opens nothing when %s', async (_name, change) => {
    const w = waiting();
    change(w);
    await w.arriveAndSettle();
    expect(w.opened).toEqual([]);
    expect(createUnsentTextStore(sessionStorage).list('grace').length).toBe(1);
  });

  it('still opens the document after a rename', async () => {
    const w = waiting();
    w.rerender({ file: { id: 'asset-1', title: 'Monthly plan' }, live: true });
    await w.arriveAndSettle();
    expect(w.opened).toEqual(['asset-1']);
  });

  it('gives each of two restores its own answer, also when the later one is answered first', async () => {
    const w = waiting();
    w.rerender({ file: { id: 'asset-3', title: 'Offsite' }, live: true });
    const later = w.result.current.restore;
    act(() => later.onRestoreStarted!());
    await w.arrive();
    act(() => later.onRestoreSettled!({ kind: 'restored', generation: 99 }));
    act(() => w.restore.onRestoreSettled!({ kind: 'restored', generation: 55 }));
    await act(async () => {});
    expect(w.told).toEqual([['asset-3', { kind: 'restored', generation: 99 }]]);
  });
});
