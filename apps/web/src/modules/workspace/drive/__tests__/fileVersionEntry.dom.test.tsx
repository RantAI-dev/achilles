// Who gets the version history of a Drive file, from which menus, and what the screens behind it
// show after a change.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { trashAsset } from '../../../../api/clients/workspace';
import { createFetchTransport } from '../../../../api/http';
import { newFile, newVersion, type Person } from '../../../../demo/__tests__/fileVersionsHarness';
import { PHONE_QUERY } from '../../../../lib/phone';
import {
  driveRuntime,
  mountDrive,
  openWorkspaceAsset,
  PersonaSwitcher,
  resetDemo,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';

const originalMatchMedia = window.matchMedia;
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(() => {
  document.head.appendChild(noMotion);
});
afterEach(() => {
  noMotion.remove();
  window.matchMedia = originalMatchMedia;
  resetDemo();
});

/** The person the Drive is mounted as, calling the demo door itself. */
function me(): Person {
  const fetch = demoRuntime!.fetch;
  return { fetch, transport: createFetchTransport({ fetch, baseUrl: '' }) };
}

async function twoVersions() {
  const file = await newFile(me(), { filename: 'notes.txt', text: 'first words', contentType: 'text/plain' });
  await newVersion(me(), file.id, { filename: 'notes.txt', text: 'second words, longer', contentType: 'text/plain' });
  return file;
}

function mount(rewrite?: DemoRewrite, options: Parameters<typeof mountDrive>[1] = {}) {
  const recorded: RecordedRequest[] = [];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mountDrive(driveRuntime(recorded, rewrite), { extra: <PersonaSwitcher />, client, ...options });
  return { recorded, client };
}

const openFile = (assetId: string) => act(() => openWorkspaceAsset!(assetId));
const historyButton = () => screen.queryByRole('button', { name: 'Version history' });
const panel = () => screen.queryByRole('dialog', { name: 'Version history' });
const download = () => screen.findByRole('button', { name: 'Download' });

/** The row or card menu of one file in the Drive list. */
async function openMenuOf(title: string): Promise<HTMLElement> {
  const name = (await screen.findAllByText(title))[0];
  let box: HTMLElement | null = name;
  while (box && !within(box).queryByRole('button', { name: 'More actions' })) box = box.parentElement;
  const trigger = within(box!).getByRole('button', { name: 'More actions' });
  await userEvent.click(trigger);
  await screen.findByRole('menuitem', { name: 'Open' });
  return trigger;
}

const item = (name: string) => screen.queryByRole('menuitem', { name });

describe('the menus of the Drive list', () => {
  it('opens the history, draws each version with the Drive viewer and gives focus back', async () => {
    await twoVersions();
    mount();
    const trigger = await openMenuOf('notes.txt');
    await userEvent.click(item('Version history')!);
    const dialog = await screen.findByRole('dialog', { name: 'Version history' });
    await within(dialog).findByText('second words, longer');
    await userEvent.click(within(await within(dialog).findByRole('list', { name: 'Versions' })).getAllByRole('button')[1]);
    await within(dialog).findByText('first words');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(panel() === null).toBe(true));
    await waitFor(() => expect(document.activeElement === trigger).toBe(true));
  });

  it('says so and offers the download for a kind with no viewer', async () => {
    await newFile(me(), { filename: 'site.zip', text: 'zipped', contentType: 'application/zip' });
    mount();
    await openMenuOf('site.zip');
    await userEvent.click(item('Version history')!);
    const dialog = await screen.findByRole('dialog', { name: 'Version history' });
    await within(dialog).findByText('There is no preview for this type of file here. Download it to open it.');
    expect(within(dialog).getByRole('button', { name: 'Download file' })).toBeTruthy();
  });

  it('offers nothing for a document', async () => {
    mount();
    await openMenuOf('Q4 Product Launch Plan');
    expect(item('Version history') === null).toBe(true);
  });

  it('offers nothing to a viewer', async () => {
    const file = await twoVersions();
    mount((req, body) => {
      if (req.method !== 'GET' || !req.path.startsWith('/v1/workspace/assets?')) return body;
      const page = body as { data: { id: string; access: object }[] };
      return {
        ...page,
        data: page.data.map((asset) =>
          asset.id === file.id ? { ...asset, access: { ...asset.access, role: 'viewer' } } : asset,
        ),
      };
    });
    await openMenuOf('notes.txt');
    expect(item('Version history') === null).toBe(true);
  });
});

describe('the open file', () => {
  it('shows the restored version without a reload', async () => {
    const file = await twoVersions();
    mount();
    openFile(file.id);
    await screen.findByText('second words, longer');
    await userEvent.click(await screen.findByRole('button', { name: 'Version history' }));
    const dialog = await screen.findByRole('dialog', { name: 'Version history' });
    await userEvent.click(within(await within(dialog).findByRole('list', { name: 'Versions' })).getAllByRole('button')[1]);
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Restore this version' }));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Restore this version' }));
    await within(dialog).findByText(/Version 1 is restored as version 3/);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(panel() === null).toBe(true));
    await screen.findByText('first words');
    expect(screen.queryByText('second words, longer') === null).toBe(true);
    expect(screen.getByText('11 B · text/plain')).toBeTruthy();
    await waitFor(() => expect(document.activeElement === historyButton()).toBe(true));
  });

  it('keeps the history on the screen when the file goes to Trash under it', async () => {
    const file = await twoVersions();
    const { client } = mount();
    openFile(file.id);
    await userEvent.click(await screen.findByRole('button', { name: 'Version history' }));
    await within(await screen.findByRole('dialog', { name: 'Version history' })).findByRole('list', { name: 'Versions' });
    await trashAsset(me().transport, file.id);
    await act(() => client.invalidateQueries());
    await screen.findByText('This file is in Trash. Restore it from Trash to see its versions.');
  });

  it('keeps its actions in one menu on a phone', async () => {
    window.matchMedia = ((query: string) =>
      ({
        matches: query === PHONE_QUERY || query === '(width < 64rem)',
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList) as typeof window.matchMedia;
    const file = await twoVersions();
    mount();
    openFile(file.id);
    await download();
    await userEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Version history' }));
    await screen.findByRole('dialog', { name: 'Version history' });
  });

  for (const [name, change] of [
    ['a viewer', { access: { role: 'viewer' } }],
    ['a file in Trash', { trashedAt: '2026-12-20T08:00:00.000Z' }],
  ] as const) {
    it(`offers nothing to ${name}`, async () => {
      const file = await twoVersions();
      mount((req, body) => {
        if (req.method !== 'GET' || req.path !== `/v1/workspace/assets/${file.id}`) return body;
        const asset = body as { access: object };
        return { ...asset, ...change, access: { ...asset.access, ...('access' in change ? change.access : {}) } };
      });
      openFile(file.id);
      // A trashed file opens its own screen, which has no file actions at all.
      await (name === 'a viewer' ? download() : screen.findByRole('button', { name: 'Restore' }));
      expect(historyButton() === null).toBe(true);
    });
  }

  for (const [name, capabilities, hybrid] of [
    ['without the capability', ['workspace'], false],
    ['on a hybrid door whose server has no file versions', ['workspace'], true],
  ] as const) {
    it(`offers nothing ${name}`, async () => {
      const file = await twoVersions();
      mount(undefined, { access: { capabilities: [...capabilities], migrated: ['workspace'], hybrid } });
      openFile(file.id);
      await download();
      expect(historyButton() === null).toBe(true);
    });
  }

  it('offers it with the capability on the server door', async () => {
    const file = await twoVersions();
    mount(undefined, {
      access: { capabilities: ['workspace', 'drive.versions'], migrated: ['workspace', 'drive.versions'] },
    });
    openFile(file.id);
    await screen.findByRole('button', { name: 'Version history' });
  });
});
