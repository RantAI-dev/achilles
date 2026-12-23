// The whole path on the demo door: the real sync client, the demo's document socket and its store.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, waitFor, within, type RenderResult } from '@testing-library/react';
import { openDocSocket } from '../../../../../api/docSocket';
import { createFetchTransport, type Transport } from '../../../../../api/http';
import type { RuntimeHandle } from '../../../../../api/RuntimeProvider';
import orgFixture from '../../../../../demo/fixtures/org.json';
import { createDemoDocSocketClass } from '../../../../../demo/docSocket';
import { SESSION_COOKIE } from '../../../../../demo/http';
import { DemoStore } from '../../../../../demo/store';
import { createDemoFetchWithStore } from '../../../../../demo/transport';
import { createBrowserDocDeps } from '../../../../../lib/docSync/browserDeps';
import { createDocSessions, type DocSessions } from '../../../../../lib/docSync/sessions';
import { ALEX_ID, ELENA_ID, mountDrive, openWorkspaceAsset, PersonaSwitcher, switchToUser } from '../../../drive/__tests__/demoDriveHarness';
import { SHEET_CHOICE_KEY } from '../../../docs/liveEditor';
import { at } from '../../screen/__tests__/support/mount';
import { BUDGET_ID, useSheetBrowser } from './sheetHarness';

// The demo holds a request with a session cookie to the server's rule: it names where it comes from.
const ORIGIN = 'http://localhost:5173';

const tabs: DocSessions[] = [];

useSheetBrowser(beforeAll, afterAll);

function closeAll(): void {
  cleanup();
  for (const tab of tabs.splice(0)) tab.destroyAll();
}

afterEach(() => {
  closeAll();
  localStorage.clear();
  sessionStorage.clear();
});

/** One demo server with its own store; each browser tab signs in with a session of its own. */
function server() {
  const store = new DemoStore();
  const demoFetch = createDemoFetchWithStore(store);
  const DemoSocket = createDemoDocSocketClass(store);
  class DocWebSocket extends DemoSocket {
    constructor(url: string) {
      super(url, { headers: { origin: ORIGIN } });
    }
  }
  let signedIn = 0;

  return function openTab(userId: string): RenderResult {
    const token = `sheet-screen-${++signedIn}`;
    store.createSession(token, userId, orgFixture.id);
    const inner = createFetchTransport({ fetch: demoFetch, baseUrl: '' });
    const transport: Transport = {
      request: (req) =>
        inner.request({ ...req, headers: { ...req.headers, cookie: `${SESSION_COOKIE}=${token}`, origin: ORIGIN } }),
    };
    const sessions = createDocSessions(
      createBrowserDocDeps({
        transport,
        openSocket: (assetId) => openDocSocket(`ws://demo.invalid/v1/crdt/${encodeURIComponent(assetId)}/ws`, DocWebSocket),
      }),
    );
    tabs.push(sessions);
    const runtime: RuntimeHandle & { loadDocSessions(): Promise<DocSessions> } = {
      router: { auth: transport, forFeature: () => transport, external: () => demoFetch },
      setActingUser: () => {},
      resetDemo: () => {},
      loadDocSessions: () => Promise.resolve(sessions),
    };
    localStorage.setItem(SHEET_CHOICE_KEY, 'on');
    const view = mountDrive(runtime, { extra: <PersonaSwitcher /> });
    act(() => switchToUser!(userId));
    act(() => openWorkspaceAsset!(BUDGET_ID));
    return view;
  };
}

const screenOf = (view: RenderResult) => view.container.querySelector<HTMLElement>('[data-sheet-screen]')!;
const statusOf = (view: RenderResult) => within(screenOf(view)).getAllByRole('status')[0].textContent;
const inputOf = (view: RenderResult) => screenOf(view).querySelector<HTMLTextAreaElement>('[data-grid-scroller] textarea')!;
const cellOf = (view: RenderResult, row: number, col: number) =>
  screenOf(view).querySelector(`[role="grid"] [role="row"][aria-rowindex="${row + 1}"] [role="gridcell"][aria-colindex="${col + 1}"]`)
    ?.textContent;
const tabsOf = (view: RenderResult) => within(screenOf(view)).queryAllByRole('tab');
// A tab says after its name who else has that sheet open.
const tabNames = (view: RenderResult) => tabsOf(view).map((tab) => tab.firstChild?.textContent);

async function saved(view: RenderResult): Promise<void> {
  await waitFor(() => expect(inputOf(view)).toBeTruthy(), { timeout: 8000 });
  await waitFor(() => expect(statusOf(view)).toBe('Saved'), { timeout: 8000 });
}

// Column A only: the budget sheet has widths of its own, so a place further right is not known here.
function write(view: RenderResult, row: number, value: string): void {
  const surface = inputOf(view).parentElement as HTMLElement;
  const press = { ...at(row, 1), button: 0, pointerId: 1, pointerType: 'mouse' };
  fireEvent.pointerDown(surface, press);
  fireEvent.pointerUp(surface, press);
  fireEvent.input(inputOf(view), { target: { value } });
  fireEvent.keyDown(inputOf(view), { key: 'Enter' });
}

const shows = (view: RenderResult, row: number, col: number, value: string) =>
  waitFor(() => expect(cellOf(view, row, col)).toBe(value), { timeout: 8000 });

describe('a shared sheet on the demo door', () => {
  it('is written by two people, undone, renamed and still there when loaded again', async () => {
    const openTab = server();
    const alex = openTab(ALEX_ID);
    await saved(alex);
    const elena = openTab(ELENA_ID);
    await saved(elena);

    write(alex, 9, 'Printing');
    write(alex, 10, 'Posters');
    await shows(elena, 9, 1, 'Printing');
    await shows(elena, 10, 1, 'Posters');

    fireEvent.click(within(screenOf(alex)).getByRole('button', { name: 'Undo' }));
    await shows(elena, 10, 1, '');
    expect(cellOf(elena, 9, 1)).toBe('Printing');

    fireEvent.doubleClick(tabsOf(alex)[0]);
    const field = within(screenOf(alex)).getByRole('textbox', { name: 'Sheet name' });
    fireEvent.change(field, { target: { value: 'Plan' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(tabNames(elena)[0]).toBe('Plan'), { timeout: 8000 });
    await saved(alex);
    closeAll();

    const again = openTab(ALEX_ID);
    await saved(again);
    await shows(again, 9, 1, 'Printing');
    expect(cellOf(again, 10, 1)).toBe('');
    expect(tabNames(again)[0]).toBe('Plan');
  }, 45000);
});
