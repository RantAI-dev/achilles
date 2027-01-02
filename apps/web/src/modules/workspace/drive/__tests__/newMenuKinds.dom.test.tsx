// The New menus on a server door without hybrid, where no kind has a capability of its own: a
// browser that chose a new screen is offered that kind, in every menu and every place.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as Y from 'yjs';
import { AccessProvider } from '../../../../api/AccessProvider';
import type { CreateAssetRequest, SpaceResponse } from '../../../../api/clients/workspace';
import { readApiConfig } from '../../../../api/config';
import { ApiError } from '../../../../api/errors';
import { MIGRATED_MODULES } from '../../../../api/migratedModules';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../store/AchillesContext';
import { HomeModule } from '../../../home/HomeModule';
import { setDocEditorOn, setSheetEditorOn, setSlideEditorOn } from '../../docs/liveEditor';
import { screenSetup, type Screen } from '../../docs/__tests__/screenHarness';
import { SHEET_SEED } from '../../sheets/model/seed';
import {
  ENGINEERING_SPACE_ID,
  Q4_LAUNCH_PROJECT_ID,
  PersonaSwitcher,
  driveRuntime,
  mountDrive,
  resetDemo,
  setProjectScope,
  setSelectedSpace,
} from './demoDriveHarness';

// `CAPABILITIES` in crates/achilles-server/src/auth/mod.rs, then what serve.rs adds with media, storage and office readers.
const SERVER_CAPABILITIES = [
  'admin', 'chat', 'contacts', 'notifications', 'contacts.departments', 'contacts.groups',
  'admin.departments', 'admin.groups', 'admin.chats', 'calendar.settings', 'calendar.events',
  'calendar.recurrence', 'calendar.rsvp', 'calendar.notifications', 'workspace', 'docs.comments',
  'slides.comments', 'docs.versions', 'drive.versions',
  'meetings', 'meetings.host', 'calls', 'meetings.recording',
  'office.import', 'docs.export', 'sheets.export',
];
// The server sends no `search`, so the palette is reachable only with it added here.
const WITH_PALETTE = [...SERVER_CAPABILITIES, 'search'];
const MIGRATED = [...MIGRATED_MODULES, 'search'];

const KINDS = [
  { kind: 'doc', label: 'Document', turnOn: setDocEditorOn },
  { kind: 'sheet', label: 'Spreadsheet', turnOn: setSheetEditorOn },
  { kind: 'slide', label: 'Presentation', turnOn: setSlideEditorOn },
] as const;
const LABELS = KINDS.map((k) => k.label);

afterEach(() => {
  cleanup();
  for (const { turnOn } of KINDS) turnOn(false);
  resetDemo();
});

const turnAllOn = () => act(() => KINDS.forEach(({ turnOn }) => turnOn(true)));

interface Door {
  room: Screen;
  posts: CreateAssetRequest[];
}

interface DoorOptions {
  capabilities?: string[];
  hybrid?: boolean;
  /** The create answers this instead of reaching the demo. */
  refuse?: ApiError;
  /** A Space that forbids creating, as the server would report it. */
  readOnlySpace?: string;
}

/** The Drive on staging's door, with the document socket played by the fake room. */
function openDrive({ capabilities = WITH_PALETTE, hybrid = false, refuse, readOnlySpace }: DoorOptions = {}): Door {
  const posts: CreateAssetRequest[] = [];
  const { screen: room, runtime } = screenSetup({
    lines: [],
    script: async (req, pass) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/assets') {
        posts.push(req.body as CreateAssetRequest);
        if (refuse) throw refuse;
      }
      const body = await pass();
      if (!readOnlySpace || req.method !== 'GET' || !req.path.startsWith('/v1/workspace/spaces')) return body;
      const page = body as { data?: SpaceResponse[] };
      if (!Array.isArray(page.data)) return body;
      return {
        ...page,
        data: page.data.map((s) =>
          s.id === readOnlySpace ? { ...s, access: { ...s.access, canCreateAssets: false } } : s
        ),
      };
    },
  });
  mountDrive(runtime, {
    extra: <PersonaSwitcher />,
    access: { capabilities, migrated: MIGRATED, hybrid },
  });
  return { room, posts };
}

const ready = () => screen.findByText('Q4 Product Launch Plan');

/** The labels of the open menu, then closes it. */
async function menuLabels(trigger: HTMLElement): Promise<string[]> {
  await userEvent.click(trigger);
  const labels = (await screen.findAllByRole('menuitem')).map((item) => item.textContent?.trim() ?? '');
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryAllByRole('menu')).toHaveLength(0));
  return labels;
}

const driveLabels = () => menuLabels(screen.getByRole('button', { name: /^New$/ }));

/** Home on its own: the server sends no `home`, so the shell never routes to it on this door. */
async function homeLabels(capabilities: string[], hybrid = false): Promise<string[]> {
  cleanup();
  const { runtime } = screenSetup({ lines: [] });
  render(
    <AccessProvider config={{ mode: 'api', hybrid }} capabilities={capabilities} migrated={MIGRATED}>
      <RuntimeProvider runtime={runtime}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <TooltipProvider>
            <HomeModule />
          </TooltipProvider>
        </AchillesProvider>
      </RuntimeProvider>
    </AccessProvider>
  );
  await screen.findByRole('heading', { level: 1, name: /^Good (morning|afternoon|evening), / });
  return menuLabels(screen.getAllByRole('button', { name: /^New$/ })[0]!);
}

/** Which of the three kinds the quick actions of the open palette name. */
async function quickKinds(): Promise<string[]> {
  await userEvent.keyboard('{Meta>}k{/Meta}');
  await screen.findByPlaceholderText(/Search Agents, Docs/);
  return LABELS.filter((label) => screen.queryAllByText(`New ${label}`).length > 0);
}

const driveKinds = (labels: string[]) => labels.filter((l) => (LABELS as string[]).includes(l));
const homeKinds = (labels: string[]) => LABELS.filter((l) => labels.includes(`New ${l}`));

/** The new screen is up: neither the card for a hidden kind nor a prototype editor. */
async function expectNewScreen(room: Screen): Promise<void> {
  await screen.findByRole('button', { name: 'Editor options' }, { timeout: 8000 });
  await waitFor(() => expect(room.loads()).toBeGreaterThan(0));
  expect(screen.queryByText("This file can't be opened here yet.") === null).toBe(true);
  expect(screen.queryByRole('note') === null).toBe(true);
}

describe('the New menus on a server door without hybrid', () => {
  for (const { kind, label, turnOn } of KINDS) {
    it(`offers a ${kind} alone when only its screen is chosen, in all three menus`, async () => {
      turnOn(true);
      openDrive();
      await ready();
      expect(driveKinds(await driveLabels())).toEqual([label]);
      expect(await quickKinds()).toEqual([label]);
      expect(homeKinds(await homeLabels(SERVER_CAPABILITIES))).toEqual([label]);
    }, 30000);
  }

  it('offers none of the three while no screen is chosen', async () => {
    openDrive();
    await ready();
    expect(driveKinds(await driveLabels())).toEqual([]);
    expect(await quickKinds()).toEqual([]);
    expect(homeKinds(await homeLabels(SERVER_CAPABILITIES))).toEqual([]);
  }, 30000);

  it('follows a choice made or taken back while the page is open', async () => {
    openDrive();
    await ready();
    turnAllOn();
    expect(driveKinds(await driveLabels())).toEqual(LABELS);
    act(() => setSheetEditorOn(false));
    expect(driveKinds(await driveLabels())).toEqual(['Document', 'Presentation']);
    expect(await quickKinds()).toEqual(['Document', 'Presentation']);
  }, 30000);

  it('offers none of the three where the server has no shared document', async () => {
    turnAllOn();
    openDrive({ capabilities: WITH_PALETTE.filter((c) => c !== 'docs.versions') });
    await ready();
    expect(driveKinds(await driveLabels())).toEqual([]);
    expect(await quickKinds()).toEqual([]);
  }, 30000);

  it('takes the choice in the address on Home too', async () => {
    window.history.replaceState(null, '', '/?sheet-editor=on');
    expect(homeKinds(await homeLabels(SERVER_CAPABILITIES))).toEqual(['Spreadsheet']);
    window.history.replaceState(null, '', '/?sheet-editor=off');
    expect(homeKinds(await homeLabels(SERVER_CAPABILITIES))).toEqual([]);
    expect(window.location.search).toBe('');
  }, 30000);

  it('offers neither Forms nor Bases, whatever is chosen', async () => {
    turnAllOn();
    openDrive();
    await ready();
    const drive = await driveLabels();
    expect(drive).not.toContain('Form');
    expect(drive).not.toContain('Base');
    await quickKinds();
    expect(screen.queryAllByText('New Form')).toHaveLength(0);
    expect(screen.queryAllByText('New Base')).toHaveLength(0);
    const home = await homeLabels(SERVER_CAPABILITIES);
    expect(home).not.toContain('New Form');
    expect(home).not.toContain('New Base');
  }, 30000);

  it('offers no document, spreadsheet or presentation on a hybrid door, whatever is chosen', async () => {
    turnAllOn();
    openDrive({ hybrid: true });
    await ready();
    const drive = await driveLabels();
    expect(driveKinds(drive)).toEqual([]);
    expect(drive).toContain('Form');
    expect(drive).toContain('Base');
    expect(await quickKinds()).toEqual([]);
    const home = await homeLabels(SERVER_CAPABILITIES, true);
    expect(homeKinds(home)).toEqual([]);
    expect(home).toContain('New Form');
  }, 30000);

  it('offers no document, spreadsheet or presentation on the demo door', async () => {
    mountDrive(driveRuntime([]));
    await ready();
    const drive = await driveLabels();
    expect(driveKinds(drive)).toEqual([]);
    expect(drive).toContain('Form');
    expect(drive).toContain('Base');
  }, 30000);

  it('keeps offering all of them on a hybrid door with no screen chosen', async () => {
    openDrive({ hybrid: true });
    await ready();
    expect(await driveLabels()).toEqual(expect.arrayContaining([...LABELS, 'Form', 'Base']));
  }, 30000);

  it('offers the three in the mode of the staging web build', async () => {
    // The two variables deploy/staging/web.Dockerfile builds with.
    const config = readApiConfig(
      { VITE_API_MODE: 'api', VITE_HYBRID_DEMO: 'false' },
      { protocol: 'https:', host: 'staging.test' }
    );
    turnAllOn();
    openDrive({ hybrid: config.hybrid });
    await ready();
    expect(driveKinds(await driveLabels())).toEqual(LABELS);
    expect(await quickKinds()).toEqual(LABELS);
    expect(homeKinds(await homeLabels(SERVER_CAPABILITIES, config.hybrid))).toEqual(LABELS);
  }, 30000);
});

const PLACES = [
  { place: 'My Drive', spaceId: null, enter: () => {} },
  {
    place: 'the open Space',
    spaceId: ENGINEERING_SPACE_ID,
    enter: () => act(() => setSelectedSpace!(ENGINEERING_SPACE_ID)),
  },
  {
    // The seed gives the launch project the Engineering Space as its default.
    place: "the project's default Space",
    spaceId: ENGINEERING_SPACE_ID,
    enter: () => act(() => setProjectScope!(Q4_LAUNCH_PROJECT_ID)),
  },
];

describe('a file made on that door', () => {
  for (const { kind, label, turnOn } of KINDS) {
    for (const { place, spaceId, enter } of PLACES) {
      it(`posts a ${kind} to ${place} and opens its new screen`, async () => {
        turnOn(true);
        const door = openDrive();
        if (kind === 'sheet') Y.applyUpdate(door.room.h.room.doc, SHEET_SEED);
        await ready();
        enter();
        await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
        await userEvent.click(await screen.findByRole('menuitem', { name: label }));
        await expectNewScreen(door.room);
        expect(door.posts).toEqual([{ kind, title: `Untitled ${label}`, spaceId }]);
      }, 30000);
    }
  }

  it('is not offered in a Space without the right to create', async () => {
    turnAllOn();
    const door = openDrive({ readOnlySpace: ENGINEERING_SPACE_ID });
    await ready();
    act(() => setSelectedSpace!(ENGINEERING_SPACE_ID));
    expect(await screen.findByRole('button', { name: 'Read-only' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^New$/ }) === null).toBe(true);
    expect(door.posts).toEqual([]);
  }, 30000);

  it('that the server refuses says so, opens nothing and adds no row', async () => {
    turnAllOn();
    const door = openDrive({
      refuse: new ApiError({ status: 403, code: 'permission_denied', message: 'You may not create files here.' }),
    });
    await ready();
    const before = screen.getAllByRole('row').length;
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Document' }));
    expect(await screen.findByText('Could not create file')).toBeTruthy();
    expect(door.posts).toHaveLength(1);
    expect(door.room.loads()).toBe(0);
    expect(screen.queryByRole('button', { name: 'Editor options' }) === null).toBe(true);
    expect(screen.getAllByRole('row')).toHaveLength(before);
    expect(screen.queryAllByText('Untitled Document')).toHaveLength(0);
  }, 30000);
});
