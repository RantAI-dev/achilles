// The version history of a sheet over the new sheet screen: its preview and a restore.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within, type RenderResult } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ALEX_ID, ELENA_ID, resetDemo } from '../../../drive/__tests__/demoDriveHarness';
import { at } from '../../screen/__tests__/support/mount';
import { closeAll, server } from './demoDoor';
import { opened, useSheetBrowser } from './sheetHarness';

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
const tabsOf = (view: RenderResult) => within(screenOf(view)).queryAllByRole('tab', { hidden: true });
const selectedIn = (root: HTMLElement) =>
  within(root).queryAllByRole('tab', { hidden: true }).find((tab) => tab.getAttribute('aria-selected') === 'true')?.firstChild?.textContent;

const saved = (view: RenderResult) =>
  waitFor(() => expect(inputOf(view) && statusOf(view)).toBe('Saved'), { timeout: 8000 });

// Column A only: the budget sheet has widths of its own, so a place further right is not known here.
function select(view: RenderResult, row: number): void {
  const surface = inputOf(view).parentElement as HTMLElement;
  const press = { ...at(row, 1), button: 0, pointerId: 1, pointerType: 'mouse' };
  fireEvent.pointerDown(surface, press);
  fireEvent.pointerUp(surface, press);
}

function write(view: RenderResult, row: number, value: string): void {
  select(view, row);
  fireEvent.input(inputOf(view), { target: { value } });
  fireEvent.keyDown(inputOf(view), { key: 'Enter' });
}

const shows = (view: RenderResult, row: number, col: number, value: string) =>
  waitFor(() => expect(cellIn(screenOf(view), row, col)).toBe(value), { timeout: 8000 });

async function openHistory(view: RenderResult): Promise<HTMLElement> {
  await userEvent.click(await within(view.container).findByRole('button', { name: 'Version history' }, { timeout: 8000 }));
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

async function nameCurrent(panel: HTMLElement, name: string): Promise<void> {
  await userEvent.click(within(panel).getByRole('button', { name: 'Name current version' }));
  await userEvent.type(within(panel).getByRole('textbox', { name: 'Version name' }), name);
  await userEvent.click(within(panel).getByRole('button', { name: 'Save' }));
  await within(panel).findByRole('button', { name: new RegExp(name) });
}

async function closePanel(panel: HTMLElement): Promise<void> {
  await userEvent.click(within(panel).getByRole('button', { name: /^(Close dialog|Done)$/ }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Version history' }) === null).toBe(true));
}

async function restoreChosen(panel: HTMLElement): Promise<void> {
  await userEvent.click(within(panel).getByRole('button', { name: 'Restore this version' }));
  within(panel).getByText('The content people see now is kept as a version.');
  await userEvent.click(within(panel).getByRole('button', { name: 'Restore this version' }));
  await within(panel).findByText('Restored. The content it replaced is kept as a version.');
}

/** A second sheet with something on it, open on the screen. */
async function addSecondSheet(view: RenderResult): Promise<void> {
  fireEvent.click(within(screenOf(view)).getByRole('button', { name: 'Add sheet' }));
  await waitFor(() => expect(tabsOf(view).length).toBe(2));
  write(view, 1, 'Second page');
  await saved(view);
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
  it('shows the version on the sheet open in the editor, and writes and opens nothing', async () => {
    const door = server();
    const alex = door.openTab(ALEX_ID);
    await saved(alex);
    await addSecondSheet(alex);
    const second = selectedIn(screenOf(alex))!;

    const panel = await openHistory(alex);
    await nameCurrent(panel, 'With the second sheet');
    const sockets = door.sockets;
    await choose(panel, /With the second sheet/);
    let region = await preview(panel);
    expect(selectedIn(region)).toBe(second);
    expect(cellIn(region, 1, 1)).toBe('Second page');
    expect(within(region).getByRole('textbox', { hidden: true }).hasAttribute('readonly')).toBe(true);

    await choose(panel, /Planned budget/);
    await waitFor(() => expect(cellIn(within(panel).getByRole('region', { name: 'Version content' }), 1, 1)).toBe('Budget Category'));
    region = await preview(panel);
    expect(within(region).getAllByRole('tab').length).toBe(1);
    expect(door.sockets).toBe(sockets);
    expect(statusOf(alex)).toBe('Saved');
  }, 40000);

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
    const doc = await opened({
      script: async (req, pass) => {
        const done = await pass();
        if (req.method === 'GET' && /\/versions\/[^/]+\/state$/.test(req.path)) {
          reads.push(req.path);
          if (held) await gate;
        }
        return done;
      },
    });
    // From here on, the only new workers are those of previews.
    const real = globalThis.Worker;
    globalThis.Worker = SilentWorker as unknown as typeof Worker;
    SilentWorker.running = 0;
    await userEvent.click(await screen.findByRole('button', { name: 'Version history' }));
    const panel = await screen.findByRole('dialog', { name: 'Version history' });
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

describe('a restore of a sheet from the history panel', () => {
  it('shows the restored sheet on the same tab, and gives back the text of an open cell edit', async () => {
    const door = server();
    const alex = door.openTab(ALEX_ID);
    await saved(alex);
    await addSecondSheet(alex);
    const second = selectedIn(screenOf(alex))!;
    let panel = await openHistory(alex);
    await nameCurrent(panel, 'Two sheets');
    await closePanel(panel);
    write(alex, 1, 'Changed since');
    await saved(alex);

    select(alex, 5);
    fireEvent.input(inputOf(alex), { target: { value: 'Draft note' } });
    panel = await openHistory(alex);
    await choose(panel, /Two sheets/);
    await preview(panel);
    await restoreChosen(panel);
    await closePanel(panel);

    await shows(alex, 1, 1, 'Second page');
    expect(selectedIn(screenOf(alex))).toBe(second);
    const notices = within(screenOf(alex)).getByRole('region', { name: 'Notices' });
    expect(notices.textContent).toContain('Draft note');
    expect(within(notices).getByRole('button', { name: 'Copy text' })).toBeTruthy();
    expect(within(screenOf(alex)).getByText('Version restored.')).toBeTruthy();
  }, 40000);

  it('tells the other person, who goes on editing', async () => {
    const door = server();
    const alex = door.openTab(ALEX_ID);
    await saved(alex);
    const elena = door.openTab(ELENA_ID);
    await saved(elena);
    write(alex, 9, 'After the plan');
    await shows(elena, 9, 1, 'After the plan');

    const panel = await openHistory(alex);
    await choose(panel, /Planned budget/);
    await preview(panel);
    await restoreChosen(panel);
    await closePanel(panel);

    await shows(elena, 9, 1, '');
    await within(screenOf(elena)).findByText('This sheet was restored to an earlier version.');
    await saved(elena);
    write(elena, 9, 'Written afterwards');
    await shows(alex, 9, 1, 'Written afterwards');
    await saved(elena);
  }, 45000);
});
