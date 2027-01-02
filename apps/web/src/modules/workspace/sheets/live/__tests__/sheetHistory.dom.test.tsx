// The version history of a sheet over the new sheet screen: its preview and a restore.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within, type RenderResult } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../../api/demoRuntime';
import { createFetchTransport, type Transport, type TransportRequest } from '../../../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../../../api/RuntimeProvider';
import { VersionHistoryPanel } from '../../../../../components/version-history/VersionHistoryPanel';
import { ALEX_ID, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { at } from '../../screen/__tests__/support/mount';
import { closeAll, server } from './demoDoor';
import SheetVersionPreview from '../SheetVersionPreview';
import { BUDGET_ID, BUDGET_TITLE, opened, useSheetBrowser } from './sheetHarness';

useSheetBrowser(beforeAll, afterAll);

const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(() => {
  document.head.appendChild(noMotion);
});
afterEach(() => {
  noMotion.remove();
  closeAll();
  resetDemo();
  localStorage.clear();
  sessionStorage.clear();
});

const screenOf = (view: RenderResult) => view.container.querySelector<HTMLElement>('[data-sheet-screen]')!;
const statusOf = (view: RenderResult) => within(screenOf(view)).getAllByRole('status', { hidden: true })[0].textContent;
const inputOf = (view: RenderResult) => screenOf(view).querySelector<HTMLTextAreaElement>('[data-grid-scroller] textarea')!;
const cellIn = (root: Element, row: number, col: number) =>
  root.querySelector(`[role="grid"] [role="row"][aria-rowindex="${row + 1}"] [role="gridcell"][aria-colindex="${col + 1}"]`)?.textContent;

const saved = (view: RenderResult) =>
  waitFor(() => expect(inputOf(view) && statusOf(view)).toBe('Saved'), { timeout: 8000 });



/** The tab the editor has selected, as the screen's history hook reads it for the preview. */
function openSheetOf(view: RenderResult): string | undefined {
  const tab = view.container.querySelector('[data-sheet-screen] [role="tab"][aria-selected="true"]');
  const found = tab?.id.slice(tab.id.indexOf('-tab-') + '-tab-'.length);
  return found;
}

type PanelScript = (req: TransportRequest, pass: () => Promise<unknown>) => Promise<unknown>;

/**
 * The history panel mounted directly beside the editor, on the same demo door: the header
 * entry is closed for a sheet, so the panel is opened here instead, previewing the sheet
 * the editor has open.
 */
async function openHistory(view: RenderResult, script?: PanelScript): Promise<HTMLElement> {
  const demo = demoRuntime!;
  const inner = createFetchTransport({ fetch: demo.fetch, baseUrl: '' });
  const transport: Transport = {
    request<T>(req: TransportRequest): Promise<T> {
      const pass = () => inner.request<unknown>(req);
      return (script ? script(req, pass) : pass()) as Promise<T>;
    },
  };
  const runtime: RuntimeHandle = {
    router: { auth: transport, forFeature: () => transport, external: () => demo.fetch },
    setActingUser: (userId) => demo.fetch.setActingUser(userId),
    resetDemo: () => {},
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const openSheet = openSheetOf(view);
  const Host = () => {
    const [open, setOpen] = useState(true);
    return (
      <VersionHistoryPanel
        assetId={BUDGET_ID}
        noun="sheet"
        title={BUDGET_TITLE}
        open={open}
        onOpenChange={setOpen}
        renderPreview={(state) => <SheetVersionPreview state={state} openSheet={openSheet} />}
      />
    );
  };
  render(
    <QueryClientProvider client={client}>
      <RuntimeProvider runtime={runtime}>
        <Host />
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return screen.findByRole('dialog', { name: 'Version history' });
}

async function choose(panel: HTMLElement, name: RegExp): Promise<void> {
  const list = await within(panel).findByRole('list', { name: 'Versions' });
  await userEvent.click(await within(list).findByRole('button', { name }));
}

/** The preview's grid, once it has drawn a version. */
async function preview(panel: HTMLElement): Promise<HTMLElement> {
  const region = within(panel).getByRole('region', { name: 'Version content' });
  await waitFor(() => expect(cellIn(region, 1, 1)).toBeTruthy(), { timeout: 8000 });
  return region;
}



async function closePanel(panel: HTMLElement): Promise<void> {
  await userEvent.click(within(panel).getByRole('button', { name: /^(Close dialog|Done)$/ }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Version history' }) === null).toBe(true));
}



/** A worker that never answers, so it stays until its calculation is ended. */
class SilentWorker {
  static running = 0;
  onmessage = null;
  private alive = true;
  constructor() {
    SilentWorker.running += 1;
  }
  postMessage(): void {}
  terminate(): void {
    if (this.alive) SilentWorker.running -= 1;
    this.alive = false;
  }
}

describe('the preview in the history panel of a sheet', () => {
  it('leaves the panel open on Escape in its grid', async () => {
    const door = server();
    const alex = door.openTab(ALEX_ID);
    await saved(alex);
    const panel = await openHistory(alex);
    await choose(panel, /Planned budget/);
    const region = await preview(panel);
    const input = within(region).getByRole('textbox', { hidden: true });
    act(() => input.focus());
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Version history' }) !== null).toBe(true);
  }, 30000);

  it('shows only the version chosen last, and ends the calculation of the others', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    const reads: string[] = [];
    const doc = await opened();
    // From here on, the only new workers are those of previews.
    const real = globalThis.Worker;
    globalThis.Worker = SilentWorker as unknown as typeof Worker;
    SilentWorker.running = 0;
    const panel = await openHistory({ container: document.body } as RenderResult, async (req, pass) => {
      const done = await pass();
      if (req.method === 'GET' && /\/versions\/[^/]+\/state$/.test(req.path)) {
        reads.push(req.path);
        if (held) await gate;
      }
      return done;
    });
    await choose(panel, /Planned budget/);
    await waitFor(async () => expect(cellIn(await preview(panel), 1, 3)).toBeDefined());
    await waitFor(() => expect(SilentWorker.running).toBe(1));

    held = true;
    await choose(panel, /Actual spend entered/);
    held = false;
    await choose(panel, /Planned budget/);
    await act(async () => release());
    await doc.settle();
    const region = await preview(panel);
    expect(within(panel).getByRole('heading', { level: 3 }).textContent).toBe('Planned budget');
    expect(cellIn(region, 2, 3)).toBe('');
    expect(SilentWorker.running).toBe(1);

    await closePanel(panel);
    await waitFor(() => expect(SilentWorker.running).toBe(0));
    globalThis.Worker = real;
  }, 40000);
});

