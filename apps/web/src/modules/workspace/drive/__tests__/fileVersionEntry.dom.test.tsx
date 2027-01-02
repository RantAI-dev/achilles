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
  ALEX_ID,
  driveRuntime,
  JORDAN_ID,
  mountDrive,
  openWorkspaceAsset,
  PersonaSwitcher,
  resetDemo,
  switchToUser,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';
import { mountShareLink } from './shareLinkOpenHarness';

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

function asPhone(): void {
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
}

const picker = () => screen.getByLabelText('New version file') as HTMLInputElement;
const textFile = (name: string, words: string) => new File([words], name, { type: 'text/plain' });
const versionPosts = (recorded: RecordedRequest[]) =>
  recorded.filter((req) => req.method === 'POST' && /\/versions$/.test(req.path));

describe('Upload new version', () => {
  it('takes one file of the same type straight into the queue', async () => {
    await twoVersions();
    const { recorded } = mount();
    const trigger = await openMenuOf('notes.txt');
    await userEvent.click(item('Upload new version')!);
    expect(picker().multiple).toBe(false);
    await waitFor(() => expect(document.activeElement === trigger).toBe(true));
    await userEvent.upload(picker(), textFile('notes.txt', 'third words'));
    await screen.findByText('New version saved');
    expect(screen.queryByRole('dialog') === null).toBe(true);
    expect(versionPosts(recorded).length).toBe(1);
  });

  it('says when somebody else uploaded after the file was chosen', async () => {
    const file = await twoVersions();
    mount();
    await openMenuOf('notes.txt');
    await userEvent.click(item('Upload new version')!);
    await newVersion(me(), file.id, { filename: 'notes.txt', text: 'from somebody else', contentType: 'text/plain' });
    await userEvent.upload(picker(), textFile('notes.txt', 'mine'));
    await screen.findByText(/Someone else also uploaded a new version\. Both are in Version history\./);
  });

  it('asks before a file of another type, and Cancel uploads nothing', async () => {
    await twoVersions();
    const { recorded } = mount();
    const trigger = await openMenuOf('notes.txt');
    await userEvent.click(item('Upload new version')!);
    const picture = new File(['pixels'], 'plan.png', { type: 'image/png' });
    await userEvent.upload(picker(), picture);
    const question = await screen.findByRole('dialog', { name: 'Replace a TXT with a PNG?' });
    expect(within(question).getByText('The current version stays in the history.')).toBeTruthy();
    await userEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));
    await waitFor(() => expect(document.activeElement === trigger).toBe(true));
    expect(versionPosts(recorded).length).toBe(0);

    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Upload new version' }));
    await userEvent.upload(picker(), picture);
    await userEvent.click(await screen.findByRole('button', { name: 'Replace' }));
    await screen.findByText('New version saved');
    expect(versionPosts(recorded).length).toBe(1);
    await waitFor(() => expect(document.activeElement === trigger).toBe(true));
  });

  it('closes the question on Back on a phone, and stays on the file', async () => {
    asPhone();
    const file = await twoVersions();
    const { recorded } = mount();
    openFile(file.id);
    await download();
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Upload new version' }));
    await userEvent.upload(picker(), new File(['pixels'], 'plan.png', { type: 'image/png' }));
    await screen.findByRole('dialog', { name: 'Replace a TXT with a PNG?' });
    await waitFor(() => expect((window.history.state as { phonePage?: string } | null)?.phonePage).toBeTruthy());
    await act(async () => window.history.back());
    await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));
    expect(screen.getByRole('heading', { level: 1, name: 'notes.txt' })).toBeTruthy();
    expect(versionPosts(recorded).length).toBe(0);
  });

  it('shows the new version of the open file without a reload', async () => {
    const file = await twoVersions();
    mount();
    openFile(file.id);
    await screen.findByText('second words, longer');
    await userEvent.click(await screen.findByRole('button', { name: 'Upload new version' }));
    await userEvent.upload(picker(), textFile('notes-v3.txt', 'third words'));
    await screen.findByText('New version saved');
    await screen.findByText('third words');
    // The name stays the file's, as in the Drive list, whatever the new version was called.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('notes.txt');
    expect(screen.getByText('11 B · text/plain')).toBeTruthy();
  });

  it('is not offered where the server takes no files, while the history stays', async () => {
    await twoVersions();
    mount(undefined, { uploadLimits: { maxBytes: null, storageConfigured: false } });
    await openMenuOf('notes.txt');
    expect(item('Upload new version') === null).toBe(true);
    expect(item('Version history') === null).toBe(false);
  });

  it('is in the menu of a grid card too', async () => {
    await twoVersions();
    mount();
    await userEvent.click(await screen.findByRole('button', { name: /grid/i }));
    await openMenuOf('notes.txt');
    expect(item('Upload new version') === null).toBe(false);
    expect(item('Version history') === null).toBe(false);
  });
});

describe('between opening the picker and the upload', () => {
  /** The open file with a chosen new version whose re-read of the file is still on its way. */
  async function chosenWhileReading(picked: File) {
    const file = await twoVersions();
    let gate: Promise<void> | null = null;
    let release = () => {};
    const { recorded } = mount((req, body) =>
      gate && req.method === 'GET' && req.path === `/v1/workspace/assets/${file.id}` ? gate.then(() => body) : body,
    );
    openFile(file.id);
    await screen.findByText('second words, longer');
    gate = new Promise<void>((resolve) => (release = resolve));
    await userEvent.click(await screen.findByRole('button', { name: 'Upload new version' }));
    await userEvent.upload(picker(), picked);
    return {
      recorded,
      release: () =>
        act(async () => {
          release();
          await new Promise((resolve) => setTimeout(resolve, 20));
        }),
    };
  }
  const leave = () => userEvent.click(screen.getByRole('button', { name: 'Back to Drive' }));
  const picture = () => new File(['pixels'], 'plan.png', { type: 'image/png' });

  it('asks against the type the file has once a file is chosen', async () => {
    const file = await twoVersions();
    mount();
    await openMenuOf('notes.txt');
    await userEvent.click(item('Upload new version')!);
    await newVersion(me(), file.id, { filename: 'notes.png', text: 'pixels', contentType: 'image/png' });
    await userEvent.upload(picker(), textFile('notes.txt', 'mine'));
    const question = await screen.findByRole('dialog', { name: 'Replace a PNG with a TXT?' });
    await userEvent.click(within(question).getByRole('button', { name: 'Replace' }));
    // The number the person saw is still the one from before that upload.
    await screen.findByText(/Someone else also uploaded a new version\./);
  });

  it('goes on with the upload when the person leaves the file', async () => {
    const { release } = await chosenWhileReading(textFile('notes.txt', 'third words'));
    await leave();
    await release();
    await screen.findByText('New version saved');
  });

  it('asks on the next screen when the type differs', async () => {
    const { release } = await chosenWhileReading(picture());
    await leave();
    await release();
    const question = await screen.findByRole('dialog', { name: 'Replace a TXT with a PNG?' });
    within(question).getByText(/becomes the new version of notes\.txt\./);
    await userEvent.click(within(question).getByRole('button', { name: 'Replace' }));
    await screen.findByText('New version saved');
  });

  it('drops the file when another person signs in', async () => {
    const { recorded, release } = await chosenWhileReading(picture());
    await act(async () => switchToUser!(JORDAN_ID));
    await release();
    expect(screen.queryByRole('dialog') === null).toBe(true);
    expect(recorded.some((req) => req.method === 'POST' && req.path.includes('/versions'))).toBe(false);
  });
});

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
    expect(item('Upload new version') === null).toBe(true);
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
    asPhone();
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
      expect(screen.queryByRole('button', { name: 'Upload new version' }) === null).toBe(true);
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

  it('offers nothing on a file opened through a share link that raises the role', async () => {
    demoRuntime!.fetch.setActingUser(ALEX_ID);
    const file = await twoVersions();
    const created = await demoRuntime!.fetch(`/v1/workspace/assets/${file.id}/share-links`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'editor', audience: 'members' }),
    });
    const { token } = (await created.json()) as { token: string };
    let opened = '';
    mountShareLink(JORDAN_ID, token, [], (req, body) => {
      if (req.path.endsWith('/share-links/open')) opened = JSON.stringify(body);
      return body;
    });
    await download();
    // The link did raise the role, so only the way in hides the entries.
    expect(opened).toContain('"role":"editor"');
    expect(historyButton() === null).toBe(true);
    expect(screen.queryByRole('button', { name: 'Upload new version' }) === null).toBe(true);
  });

  it('offers it with the capability on the server door', async () => {
    const file = await twoVersions();
    mount(undefined, {
      access: { capabilities: ['workspace', 'drive.versions'], migrated: ['workspace', 'drive.versions'] },
    });
    openFile(file.id);
    await screen.findByRole('button', { name: 'Version history' });
  });
});

describe('the open panel of a file', () => {
  const backToDrive = () => screen.getByRole('button', { name: 'Back to Drive' });

  it('closes when another file is opened, and does not come back with the first', async () => {
    const first = await twoVersions();
    const second = await newFile(me(), { filename: 'second.txt', text: 'second file words', contentType: 'text/plain' });
    await newVersion(me(), second.id, {
      filename: 'second.txt',
      text: 'second file, newer words',
      contentType: 'text/plain',
    });
    mount();
    openFile(first.id);
    await download();
    await userEvent.click(await screen.findByRole('button', { name: 'Version history' }));
    await within(await screen.findByRole('dialog', { name: 'Version history' })).findByRole('list', {
      name: 'Versions',
    });

    // The panel holds the background while it is open, so the other file is opened as a
    // navigation to it would open it.
    openFile(second.id);
    await download();
    await waitFor(() => expect(panel() === null).toBe(true));

    await userEvent.click(backToDrive());
    openFile(first.id);
    await download();
    expect(panel() === null).toBe(true);
  });

  it('closes when the person changes to one without the right to the file', async () => {
    const file = await twoVersions();
    mount();
    openFile(file.id);
    await download();
    await userEvent.click(await screen.findByRole('button', { name: 'Version history' }));
    await within(await screen.findByRole('dialog', { name: 'Version history' })).findByRole('list', {
      name: 'Versions',
    });

    await act(async () => switchToUser!(JORDAN_ID));
    await waitFor(() => expect(panel() === null).toBe(true));
  });

  it('puts focus on Back to Trash when the button that opened it is gone', async () => {
    const file = await twoVersions();
    const { client } = mount();
    openFile(file.id);
    await download();
    await userEvent.click(await screen.findByRole('button', { name: 'Version history' }));
    await within(await screen.findByRole('dialog', { name: 'Version history' })).findByRole('list', {
      name: 'Versions',
    });

    await trashAsset(me().transport, file.id);
    await act(() => client.invalidateQueries());
    await screen.findByText('This file is in Trash. Restore it from Trash to see its versions.');
    expect(historyButton() === null).toBe(true);

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(panel() === null).toBe(true));
    await waitFor(() =>
      expect(document.activeElement === screen.getByRole('button', { name: 'Back to Trash' })).toBe(true)
    );
  });
});
