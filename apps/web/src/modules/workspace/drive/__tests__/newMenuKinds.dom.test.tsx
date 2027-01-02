// The New menus on a server door: a document, spreadsheet or presentation is offered in no
// menu and no place, whatever the door or screen choice; a form is made in every place.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
import { demoRuntime } from '../../../../api/demoRuntime';
import { createFetchTransport, type Transport, type TransportRequest } from '../../../../api/http';
import type { RuntimeHandle } from '../../../../api/RuntimeProvider';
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
  { kind: 'doc', label: 'Document', turnOn: (on: boolean) => on ? localStorage.setItem('achilles.docEditor', 'on') : localStorage.removeItem('achilles.docEditor') },
  { kind: 'sheet', label: 'Spreadsheet', turnOn: (on: boolean) => on ? localStorage.setItem('achilles.sheetEditor', 'on') : localStorage.removeItem('achilles.sheetEditor') },
  { kind: 'slide', label: 'Presentation', turnOn: (on: boolean) => on ? localStorage.setItem('achilles.slideEditor', 'on') : localStorage.removeItem('achilles.slideEditor') },
] as const;
const LABELS = KINDS.map((k) => k.label);

afterEach(() => {
  cleanup();
  for (const { turnOn } of KINDS) turnOn(false);
  resetDemo();
});

const turnAllOn = () => act(() => KINDS.forEach(({ turnOn }) => turnOn(true)));

interface Door {
  posts: CreateAssetRequest[];
}

type Script = (req: TransportRequest, pass: () => Promise<unknown>) => Promise<unknown>;

/** A runtime handle whose transport sees each request before the demo does. */
function doorRuntime(script: Script): RuntimeHandle {
  const demo = demoRuntime!;
  const inner = createFetchTransport({ fetch: demo.fetch, baseUrl: '' });
  const transport: Transport = {
    request<T>(req: TransportRequest): Promise<T> {
      const pass = () => inner.request<unknown>(req);
      return script(req, pass) as Promise<T>;
    },
  };
  return {
    router: { auth: transport, forFeature: () => transport, external: () => demo.fetch },
    setActingUser: (userId) => demo.fetch.setActingUser(userId),
    resetDemo: () => {},
  };
}

interface DoorOptions {
  capabilities?: string[];
  hybrid?: boolean;
  /** The create answers this instead of reaching the demo. */
  refuse?: ApiError;
  /** A Space that forbids creating, as the server would report it. */
  readOnlySpace?: string;
}

/** The Drive on staging's door. */
function openDrive({ capabilities = WITH_PALETTE, hybrid = false, refuse, readOnlySpace }: DoorOptions = {}): Door {
  const posts: CreateAssetRequest[] = [];
  const runtime = doorRuntime(async (req, pass) => {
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
  );
  mountDrive(runtime, {
    extra: <PersonaSwitcher />,
    access: { capabilities, migrated: MIGRATED, hybrid },
  });
  return { posts };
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
  const runtime = doorRuntime(async (_req, pass) => pass());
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

describe('the New menus on a server door without hybrid', () => {
  for (const { label, turnOn } of KINDS) {
    it(`offers no ${label} when only its screen is chosen, in all three menus`, async () => {
      turnOn(true);
      openDrive();
      await ready();
      expect(driveKinds(await driveLabels())).toEqual([]);
      expect(await quickKinds()).toEqual([]);
      expect(homeKinds(await homeLabels(SERVER_CAPABILITIES))).toEqual([]);
    }, 30000);
  }

  it('offers none of the three while no screen is chosen', async () => {
    openDrive();
    await ready();
    expect(driveKinds(await driveLabels())).toEqual([]);
    expect(await quickKinds()).toEqual([]);
    expect(homeKinds(await homeLabels(SERVER_CAPABILITIES))).toEqual([]);
  }, 30000);

  it('a choice made or taken back while the page is open offers none of the three', async () => {
    openDrive();
    await ready();
    turnAllOn();
    expect(driveKinds(await driveLabels())).toEqual([]);
    act(() => KINDS[1].turnOn(false));
    expect(driveKinds(await driveLabels())).toEqual([]);
    expect(await quickKinds()).toEqual([]);
  }, 30000);

  it('offers none of the three where the server has no shared document', async () => {
    turnAllOn();
    openDrive({ capabilities: WITH_PALETTE.filter((c) => c !== 'docs.versions') });
    await ready();
    expect(driveKinds(await driveLabels())).toEqual([]);
    expect(await quickKinds()).toEqual([]);
  }, 30000);

  it('a sheet-editor choice in the address offers no Spreadsheet on Home', async () => {
    window.history.replaceState(null, '', '/?sheet-editor=on');
    expect(homeKinds(await homeLabels(SERVER_CAPABILITIES))).toEqual([]);
    window.history.replaceState(null, '', '/?sheet-editor=off');
    expect(homeKinds(await homeLabels(SERVER_CAPABILITIES))).toEqual([]);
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

  it('offers none of the three on a hybrid door with no screen chosen', async () => {
    openDrive({ hybrid: true });
    await ready();
    const drive = await driveLabels();
    expect(driveKinds(drive)).toEqual([]);
    expect(drive).toEqual(expect.arrayContaining(['Form', 'Base']));
  }, 30000);

  it('offers none of the three in the mode of the staging web build', async () => {
    // The two variables deploy/staging/web.Dockerfile builds with.
    const config = readApiConfig(
      { VITE_API_MODE: 'api', VITE_HYBRID_DEMO: 'false' },
      { protocol: 'https:', host: 'staging.test' }
    );
    turnAllOn();
    openDrive({ hybrid: config.hybrid });
    await ready();
    expect(driveKinds(await driveLabels())).toEqual([]);
    expect(await quickKinds()).toEqual([]);
    expect(homeKinds(await homeLabels(SERVER_CAPABILITIES, config.hybrid))).toEqual([]);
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
  for (const { place, spaceId, enter } of PLACES) {
    it(`posts a form to ${place}`, async () => {
      const door = openDrive({ hybrid: true });
      await ready();
      enter();
      await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Form' }));
      await waitFor(() => expect(door.posts).toEqual([{ kind: 'form', title: 'Untitled Form', spaceId }]));
    }, 30000);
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
    const door = openDrive({
      hybrid: true,
      refuse: new ApiError({ status: 403, code: 'permission_denied', message: 'You may not create files here.' }),
    });
    await ready();
    const before = screen.getAllByRole('row').length;
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Form' }));
    expect(await screen.findByText('Could not create file')).toBeTruthy();
    expect(door.posts).toEqual([{ kind: 'form', title: 'Untitled Form', spaceId: null }]);
    expect(screen.queryByRole('button', { name: 'Editor options' }) === null).toBe(true);
    expect(screen.getAllByRole('row')).toHaveLength(before);
    expect(screen.queryAllByText('Untitled Form')).toHaveLength(0);
  }, 30000);
});
