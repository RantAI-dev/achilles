// Who gets the new sheet screen, and what is loaded for those who did not choose it.
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetResponse } from '../../../../../api/clients/workspace';
import { ApiError } from '../../../../../api/errors';
import { setOpenedShareLink } from '../../../shareLinkOpened';
import {
  ALEX_ID,
  driveRuntime,
  mountDrive,
  openWorkspaceAsset,
  PersonaSwitcher,
  resetDemo,
  type DemoRewrite,
} from '../../../drive/__tests__/demoDriveHarness';
import { CHOICE_KEY, isDocEditorOn, isSheetEditorOn, SHEET_CHOICE_KEY, useShowsSheetScreen } from '../../../docs/liveEditor';
import { LiveSheetScreen } from '../LiveSheetScreen';
import * as sheetText from '../sheetText';
import { BUDGET_ID, BUDGET_TITLE, input, NoEngineWorker, opened, openSheet, root, useSheetBrowser } from './sheetHarness';

useSheetBrowser(beforeAll, afterAll);

const DETAIL = `/v1/workspace/assets/${BUDGET_ID}`;
const SERVER_DOOR = ['workspace', 'docs.versions'];
const PROTOTYPE = /This editor is a prototype/;

afterEach(() => resetDemo());

const choose = () => localStorage.setItem(SHEET_CHOICE_KEY, 'on');
const menu = () => screen.queryByRole('button', { name: 'Editor options' });
const findOldScreen = () => screen.findByPlaceholderText(/Excel formula|Read-only cell/, {}, { timeout: 8000 });
const card = () => screen.queryByText("This file can't be opened here yet.");

function open(mount: Parameters<typeof mountDrive>[1] = {}, rewrite?: DemoRewrite) {
  mountDrive(driveRuntime([], rewrite), { extra: <PersonaSwitcher />, ...mount });
  act(() => openWorkspaceAsset!(BUDGET_ID));
}

const Probe = () => {
  useShowsSheetScreen(undefined, null);
  return null;
};

describe('the choice of the sheet screen', () => {
  it('is off until a browser chooses it, and nothing of the new screen is asked for', async () => {
    const workers = NoEngineWorker.started;
    // Only this call fetches the text functions, and only the worker the engine.
    const texts = spyOn(sheetText, 'createSheetText');
    const doc = openSheet({ chosen: false });
    await findOldScreen();
    await doc.settle();
    expect(menu() === null).toBe(true);
    expect(root() === null).toBe(true);
    expect(isSheetEditorOn()).toBe(false);
    expect(doc.loads()).toBe(0);
    expect(doc.h.room.connections.length).toBe(0);
    expect(NoEngineWorker.started).toBe(workers);
    expect(texts).not.toHaveBeenCalled();
    texts.mockRestore();
  }, 20000);

  it('is not the choice of the document screen', () => {
    localStorage.setItem(CHOICE_KEY, 'on');
    expect(isSheetEditorOn()).toBe(false);
    localStorage.removeItem(CHOICE_KEY);
    choose();
    expect(isDocEditorOn()).toBe(false);
    expect(isSheetEditorOn()).toBe(true);
  });

  it('takes the parameter out of the address and keeps the others', () => {
    window.history.replaceState(null, '', '/workspace?sheet-editor=on&q=plan#top');
    render(<Probe />);
    expect(isSheetEditorOn()).toBe(true);
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/workspace?q=plan#top');
  });

  it('turns it off again from the address', () => {
    choose();
    window.history.replaceState(null, '', '/workspace?sheet-editor=off');
    render(<Probe />);
    expect(isSheetEditorOn()).toBe(false);
    expect(window.location.search).toBe('');
  });

  it('is off when the storage throws', () => {
    choose();
    const kept = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get: () => {
        throw new Error('blocked');
      },
    });
    try {
      expect(isSheetEditorOn()).toBe(false);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', kept);
    }
  });

  it('shows the new screen, and the menu goes back to the old one at once', async () => {
    const doc = await opened();
    await userEvent.click(screen.getByRole('button', { name: 'Editor options' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Use the old screen' }));
    await findOldScreen();
    expect(menu() === null).toBe(true);
    expect(isSheetEditorOn()).toBe(false);
    await doc.advance(1_000);
    expect(doc.h.room.live().length).toBe(0);
  }, 20000);

  it('takes the place of the card on the server door, only when chosen', async () => {
    open({ access: { capabilities: SERVER_DOOR, migrated: SERVER_DOOR } });
    await screen.findByText("This file can't be opened here yet.");
    expect(menu() === null).toBe(true);
    resetDemo();
  }, 20000);

  it('has no card on the server door when chosen', async () => {
    choose();
    open({ access: { capabilities: SERVER_DOOR, migrated: SERVER_DOOR } });
    await screen.findByRole('button', { name: 'Editor options' }, { timeout: 8000 });
    expect(card() === null).toBe(true);
  }, 20000);

  it('has no prototype note above it', async () => {
    choose();
    open({ access: { capabilities: SERVER_DOOR, migrated: SERVER_DOOR, hybrid: true } });
    await screen.findByRole('button', { name: 'Editor options' }, { timeout: 8000 });
    expect(screen.queryByText(PROTOTYPE) === null).toBe(true);
  }, 20000);

  it('is not for a door without the document socket', async () => {
    choose();
    open({ access: { capabilities: ['workspace'], migrated: ['workspace'] } });
    await screen.findByText("This file can't be opened here yet.");
    expect(menu() === null).toBe(true);
  }, 20000);

  it('is not for a person who has the file by a share link alone', async () => {
    choose();
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method === 'GET' && req.path === DETAIL) {
        throw new ApiError({ status: 403, code: 'permission_denied', message: 'm' });
      }
      return body;
    };
    const res = await (await import('../../../../../api/demoRuntime')).demoRuntime!.fetch(DETAIL);
    const asset = (await res.json()) as AssetResponse;
    open({}, rewrite);
    act(() =>
      setOpenedShareLink({ linkId: 'l1', assetId: BUDGET_ID, asset, linkRole: 'editor', expiresAt: null, epoch: 0, userId: ALEX_ID }),
    );
    await findOldScreen();
    await waitFor(() => expect(menu() === null).toBe(true));
  }, 20000);
});

describe('the screen that is loaded when it is shown', () => {
  it('says that it loads, and offers another try when that fails', async () => {
    let broken = true;
    const Stub = () => <p>The sheet itself</p>;
    const load = () => (broken ? Promise.reject(new Error('chunk')) : Promise.resolve({ default: Stub }));
    render(<LiveSheetScreen assetId={BUDGET_ID} title="Budget" load={load} />);
    expect(screen.getByRole('status').textContent).toBe('Loading sheet…');
    await screen.findByText('The editor could not be loaded');
    broken = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('The sheet itself');
  });

  /** Every module that comes with `entry` at once, by the imports that are not of types alone. */
  function comesWith(entry: string): { files: Set<string>; packages: Set<string> } {
    const files = new Set<string>();
    const packages = new Set<string>();
    const src = resolve(import.meta.dir, '../../../../..');
    const walk = (file: string) => {
      const name = relative(src, file);
      if (files.has(name)) return;
      files.add(name);
      const text = readFileSync(file, 'utf8');
      for (const [, clause, from] of text.matchAll(/^(?:import|export)\s+(?!type\b)([^;'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)) {
        if (clause && /^\{(\s*type\s+\w+(\s+as\s+\w+)?\s*,?)+\}\s+from\s+$/.test(clause)) continue;
        if (!from.startsWith('.')) {
          packages.add(from);
          continue;
        }
        const base = join(dirname(file), from);
        const next = [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find(existsSync);
        if (next) walk(next);
      }
    };
    walk(join(src, entry));
    return { files, packages };
  }

  it.each([
    'modules/workspace/sheets/live/LiveSheetScreen.tsx',
    'modules/workspace/docs/liveEditor.ts',
    'modules/workspace/docs/docSessions.ts',
  ])('brings no yjs, no sheet editor and no worker with %s', (entry) => {
    const { files, packages } = comesWith(entry);
    expect([...packages].filter((name) => name === 'yjs' || name.startsWith('y-'))).toEqual([]);
    expect([...files].filter((name) => /workspace\/sheets\/(screen|model|calc|grid)\/|live\/SheetScreen/.test(name))).toEqual([]);
  });
});

describe('a sheet that is opened in the Drive', () => {
  const focused = () => waitFor(() => expect(document.activeElement === input()).toBe(true), { timeout: 8000 });

  it('has the grid focused, also when it is opened again with a click on the file', async () => {
    await opened();
    await focused();
    await userEvent.click(screen.getByRole('button', { name: 'Recent' }));
    await waitFor(() => expect(root() === null).toBe(true));
    await userEvent.click(await screen.findByText(BUDGET_TITLE, { selector: 'tr span' }));
    await focused();
  }, 30000);
});
