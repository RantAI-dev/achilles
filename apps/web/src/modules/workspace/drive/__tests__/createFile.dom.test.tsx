// One create hook for every caller: each screen posts the file to the server, the place rules
// decide its Space, one create runs at a time, and a person switch mid-create opens nothing.
import { afterEach, describe, expect, it } from 'bun:test';
import { useState } from 'react';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import type { AssetResponse, CreateAssetRequest, SpaceResponse } from '../../../../api/clients/workspace';
import { ApiError } from '../../../../api/errors';
import { demoRuntime } from '../../../../api/demoRuntime';
import { PERSISTENCE_STORAGE_KEY } from '../../../../data/persistence';
import { getAssetContent, setAssetContent } from '../../../../store/assetContent';
import { resetShareLinkSession } from '../../shareLinkOpened';
import { useCreateFile, type CreateFileOptions, type CreateFileResult } from '../../useCreateFile';
import {
  CHRIS_ID,
  ENGINEERING_SPACE_ID,
  JORDAN_ID,
  Q4_LAUNCH_PROJECT_ID,
  TAYLOR_ID,
  PersonaSwitcher,
  addBaseRecord,
  driveRuntime,
  mountDrive,
  navigateToEntity,
  openWorkspaceAsset,
  resetDemo,
  resetDemoData,
  setProjectScope,
  setSelectedSpace,
  switchToUser,
  waitForRequest,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';
import { LAUNCH_PLAN_ID, mountAs } from './shareHarness';
import {
  LINK_DOC,
  NOT_AVAILABLE,
  createLinkedDoc,
  grantJordan,
  mountShareLink,
} from './shareLinkOpenHarness';

const ROADMAP_BASE_ID = 'b62e0f49-9497-5dc1-b67e-ab41b5e8633d';
const FEEDBACK_BASE_ID = 'd1b5191e-b674-5945-8df3-7201b71abf72';
const LAUNCH_PLAN_DESCRIPTION =
  'Launch checklist, rollout timeline, and embedded Product Roadmap table for Q4.';

const createsOf = (recorded: RecordedRequest[]) =>
  recorded.filter((r) => r.method === 'POST' && r.path === '/v1/workspace/assets');
const createBodies = (recorded: RecordedRequest[]) =>
  createsOf(recorded).map((r) => r.body as CreateAssetRequest);

/** A probe handing the test the hook's create function, inside the mounted shell. */
type ProbeCreate = (
  kind: 'doc' | 'sheet' | 'slide' | 'form' | 'base',
  options?: CreateFileOptions
) => Promise<CreateFileResult>;
let probeCreate: ProbeCreate | null = null;
let secondCreate: ProbeCreate | null = null;
/** Unmounts both probes, as a screen that started a create and was then left. */
let hideProbes: (() => void) | null = null;
function CreateProbe({ second = false }: { second?: boolean }) {
  const create = useCreateFile().createFile;
  if (second) secondCreate = create;
  else probeCreate = create;
  return null;
}
function Probes() {
  const [shown, setShown] = useState(true);
  hideProbes = () => setShown(false);
  return shown ? (
    <>
      <CreateProbe />
      <CreateProbe second />
    </>
  ) : null;
}

function mountWithProbe(recorded: RecordedRequest[] = [], rewrite?: DemoRewrite, client?: QueryClient) {
  return mountDrive(driveRuntime(recorded, rewrite), {
    extra: (
      <>
        <PersonaSwitcher />
        <Probes />
      </>
    ),
    client,
  });
}

/** Rewrites the Spaces answer so one Space forbids creating, as the server would report it. */
function forbidCreatesIn(spaceId: string): DemoRewrite {
  return (req, body) => {
    if (req.method !== 'GET' || !req.path.startsWith('/v1/workspace/spaces')) return body;
    const page = body as { data: SpaceResponse[] };
    if (!Array.isArray(page.data)) return body;
    return {
      ...page,
      data: page.data.map((s) =>
        s.id === spaceId ? { ...s, access: { ...s.access, canCreateAssets: false } } : s
      ),
    };
  };
}

afterEach(() => {
  cleanup();
  resetDemo();
  resetShareLinkSession();
  window.localStorage?.removeItem(PERSISTENCE_STORAGE_KEY);
});

describe('creating a file through the one hook', () => {
  it('the Drive New menu posts a Document to My Drive, opens it, and lists it afterwards', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Document' }));

    const post = await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/workspace/assets');
    expect(post.body).toEqual({ kind: 'doc', title: 'Untitled Document', spaceId: null });
    expect((await screen.findAllByRole('heading', { level: 1, name: 'Untitled Document' })).length).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    expect(await screen.findByText('Untitled Document')).toBeTruthy();
  });

  it('Home New posts a Spreadsheet and ignores the Space selected earlier', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    act(() => setSelectedSpace!(ENGINEERING_SPACE_ID));
    await userEvent.click(screen.getAllByRole('button', { name: 'Home' })[0]!);
    await userEvent.click((await screen.findAllByRole('button', { name: /^New$/ }))[0]!);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'New Spreadsheet' }));

    const post = await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/workspace/assets');
    expect(post.body).toEqual({ kind: 'sheet', title: 'Untitled Spreadsheet', spaceId: null });
  });

  it('the palette quick action posts a Presentation', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    await userEvent.keyboard('{Meta>}k{/Meta}');
    await userEvent.click(await screen.findByText('New Presentation'));

    const post = await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/workspace/assets');
    expect(post.body).toEqual({ kind: 'slide', title: 'Untitled Presentation', spaceId: null });
  });

  it('the Base dialog posts a Base with its template title and rows, then closes', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Base' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Name'), 'My Tracker');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create Base' }));

    const post = await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/workspace/assets');
    expect(post.body).toEqual({ kind: 'base', title: 'My Tracker', spaceId: null });
    expect(await screen.findByDisplayValue('Kickoff & Scope Alignment')).toBeTruthy();
    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
  });

  it('Generate Linked Form posts the form after the click and toasts only once it exists', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    act(() => openWorkspaceAsset!(ROADMAP_BASE_ID));
    expect((await screen.findAllByText('Product Roadmap')).length).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole('button', { name: 'Base tools' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /Generate Linked Form/ }));

    await waitFor(() => expect(createBodies(recorded).some((b) => b.kind === 'form')).toBe(true));
    // The Roadmap Base sits in the Engineering Space, which Alex may create in.
    expect(createBodies(recorded).find((b) => b.kind === 'form')).toEqual({
      kind: 'form',
      title: 'Product Roadmap Intake Form',
      spaceId: ENGINEERING_SPACE_ID,
    });
    expect(await screen.findByText('Created new FORM')).toBeTruthy();
    expect(
      (await screen.findAllByRole('heading', { level: 1, name: 'Product Roadmap Intake Form' }))
        .length
    ).toBeGreaterThan(0);
    expect(createsOf(recorded)).toHaveLength(1);
  });
});

describe('where a created file lands', () => {
  it('the Workspace screen creates in its selected Space', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    act(() => setSelectedSpace!(ENGINEERING_SPACE_ID));
    await screen.findByRole('heading', { level: 1, name: /Engineering/ });
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Document' }));

    const post = await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/workspace/assets');
    expect(post.body).toEqual({
      kind: 'doc',
      title: 'Untitled Document',
      spaceId: ENGINEERING_SPACE_ID,
    });
  });

  it('a selected Space without the create right is refused and nothing is posted', async () => {
    const recorded: RecordedRequest[] = [];
    mountWithProbe(recorded, forbidCreatesIn(ENGINEERING_SPACE_ID));
    await screen.findByText('Q4 Product Launch Plan');
    act(() => setSelectedSpace!(ENGINEERING_SPACE_ID));
    await act(async () => {
      await probeCreate!('doc', { fromWorkspace: true });
    });

    expect(await screen.findByText('Read-only Space')).toBeTruthy();
    expect(screen.getByText(/view-only access in/)).toBeTruthy();
    expect(createsOf(recorded)).toHaveLength(0);

    // The refusal frees the app-wide guard: the next create posts.
    act(() => setSelectedSpace!(null));
    await act(async () => {
      await probeCreate!('doc', { fromWorkspace: true });
    });
    expect(createBodies(recorded)).toEqual([{ kind: 'doc', title: 'Untitled Document', spaceId: null }]);
  });

  it('a Form from the Workspace screen lands in the selected Space, not beside its default Base', async () => {
    // Chris's feedback Base sits in no Space; Alex may read it, so it becomes the default backing.
    demoRuntime!.fetch.setActingUser(CHRIS_ID);
    const granted = await demoRuntime!.fetch(`/v1/workspace/assets/${FEEDBACK_BASE_ID}/grants`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alex@rantai.test', role: 'viewer', notify: false }),
    });
    expect(granted.status).toBe(201);
    const recorded: RecordedRequest[] = [];
    mountWithProbe(recorded);
    await screen.findByText('Q4 Product Launch Plan');
    act(() => setSelectedSpace!(ENGINEERING_SPACE_ID));
    let result: CreateFileResult | null = null;
    await act(async () => {
      result = await probeCreate!('form', { fromWorkspace: true });
    });
    expect(createBodies(recorded)).toEqual([
      { kind: 'form', title: 'Untitled Form', spaceId: ENGINEERING_SPACE_ID },
    ]);
    const created = (result as unknown as { asset: AssetResponse }).asset;
    expect(getAssetContent(created.id)?.backingBaseId).toBe(FEEDBACK_BASE_ID);
  });

  it('the Base dialog opened over the Workspace screen uses its selected Space', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    act(() => setSelectedSpace!(ENGINEERING_SPACE_ID));
    await screen.findByRole('heading', { level: 1, name: /Engineering/ });
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Base' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Base' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create Base' }));
    const post = await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/workspace/assets');
    expect((post.body as CreateAssetRequest).spaceId).toBe(ENGINEERING_SPACE_ID);
  });

  it('a scoped project default Space takes the file when creating there is allowed', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    act(() => setProjectScope!(Q4_LAUNCH_PROJECT_ID));
    await userEvent.click(screen.getAllByRole('button', { name: 'Home' })[0]!);
    await userEvent.click((await screen.findAllByRole('button', { name: /^New$/ }))[0]!);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'New Document' }));

    const post = await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/workspace/assets');
    expect(post.body).toEqual({
      kind: 'doc',
      title: 'Untitled Document',
      spaceId: ENGINEERING_SPACE_ID,
    });
  });

  it('a scoped project default Space without the right falls back to My Drive', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded, forbidCreatesIn(ENGINEERING_SPACE_ID)), {
      extra: <PersonaSwitcher />,
    });
    await screen.findByText('Q4 Product Launch Plan');
    act(() => setProjectScope!(Q4_LAUNCH_PROJECT_ID));
    await userEvent.click(screen.getAllByRole('button', { name: 'Home' })[0]!);
    await userEvent.click((await screen.findAllByRole('button', { name: /^New$/ }))[0]!);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'New Document' }));

    const post = await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/workspace/assets');
    expect(post.body).toEqual({ kind: 'doc', title: 'Untitled Document', spaceId: null });
  });

  it('a guest always gets My Drive, even scoped to a project', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded), { extra: <PersonaSwitcher /> });
    act(() => switchToUser!(TAYLOR_ID));
    act(() => setProjectScope!(Q4_LAUNCH_PROJECT_ID));
    await userEvent.click(screen.getAllByRole('button', { name: 'Home' })[0]!);
    await userEvent.click((await screen.findAllByRole('button', { name: /^New$/ }))[0]!);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'New Document' }));

    const post = await waitForRequest(recorded, (r) => r.method === 'POST' && r.path === '/v1/workspace/assets');
    expect(post.body).toEqual({ kind: 'doc', title: 'Untitled Document', spaceId: null });
  });
});

describe('one create at a time, and who may finish it', () => {
  it('two quick creates post once', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rewrite: DemoRewrite = async (req, body) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/assets') await gate;
      return body;
    };
    const recorded: RecordedRequest[] = [];
    mountWithProbe(recorded, rewrite);
    await screen.findByText('Q4 Product Launch Plan');

    let first: Promise<CreateFileResult> | null = null;
    let second: Promise<CreateFileResult> | null = null;
    // Two screens, not one: the guard belongs to the app.
    act(() => {
      first = probeCreate!('doc');
      second = secondCreate!('sheet');
    });
    release();
    await act(async () => {
      await first;
      await second;
    });
    expect(createsOf(recorded)).toHaveLength(1);
    expect(first).not.toBeNull();
  });

  it('a person switch while the POST runs opens nothing, toasts nothing, writes no content', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let createdId = '';
    const rewrite: DemoRewrite = async (req, body) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/assets') {
        await gate;
        createdId = (body as AssetResponse).id;
      }
      return body;
    };
    const recorded: RecordedRequest[] = [];
    mountWithProbe(recorded, rewrite);
    await screen.findByText('Q4 Product Launch Plan');
    const toastsBefore = toast.getHistory().length;

    let pending: Promise<CreateFileResult> | null = null;
    act(() => {
      pending = probeCreate!('doc');
    });
    await waitFor(() => expect(createsOf(recorded)).toHaveLength(1));
    // The screen that asked is gone too, so only the live session can tell.
    act(() => hideProbes!());
    act(() => switchToUser!(JORDAN_ID));
    release();
    await act(async () => {
      await pending;
    });

    expect(createdId).not.toBe('');
    expect(getAssetContent(createdId)).toBeUndefined();
    expect(screen.queryAllByRole('heading', { level: 1, name: 'Untitled Document' })).toHaveLength(0);
    const newTitles = (toast.getHistory().slice(toastsBefore) as { title?: string }[]).map((t) => t.title);
    expect(newTitles).not.toContain('Created new DOC');
  });

  it('leaving the starting module keeps the person put and offers Open in the toast', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rewrite: DemoRewrite = async (req, body) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/assets') await gate;
      return body;
    };
    const recorded: RecordedRequest[] = [];
    mountWithProbe(recorded, rewrite);
    await screen.findByText('Q4 Product Launch Plan');
    const toastsBefore = toast.getHistory().length;

    let pending: Promise<CreateFileResult> | null = null;
    act(() => {
      pending = probeCreate!('doc');
    });
    await waitFor(() => expect(createsOf(recorded)).toHaveLength(1));
    act(() => hideProbes!());
    await userEvent.click(screen.getAllByRole('button', { name: 'Home' })[0]!);
    release();
    const result = await act(async () => pending);
    expect(result?.ok).toBe(true);
    expect(getAssetContent((result as { asset: AssetResponse }).asset.id)?.description).toBe(
      'Collaborative document with inline comments.'
    );
    expect(screen.queryAllByRole('heading', { level: 1, name: 'Untitled Document' })).toHaveLength(0);

    // The toast carries an Open action; invoke it as a click on it would.
    type ToastLike = { action?: { label?: string; onClick: (event: never) => void } };
    const entry = (toast.getHistory().slice(toastsBefore) as ToastLike[]).find(
      (t) => t.action?.label === 'Open'
    );
    expect(entry).toBeTruthy();
    act(() => entry!.action!.onClick({} as never));
    expect(
      (await screen.findAllByRole('heading', { level: 1, name: 'Untitled Document' })).length
    ).toBeGreaterThan(0);
  });
});

describe('a refused create', () => {
  const refuseCreates: DemoRewrite = (req, body) => {
    if (req.method === 'POST' && req.path === '/v1/workspace/assets') {
      throw new ApiError({ status: 403, code: 'access_denied', message: 'Creating files here is not allowed.' });
    }
    return body;
  };

  it('shows the message, keeps the Base dialog open, and opens no file', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded, refuseCreates), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Base' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create Base' }));

    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(within(dialog).getByRole('alert').textContent).toContain('Creating files here is not allowed.');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryAllByRole('heading', { level: 1, name: 'Project Tracker' })).toHaveLength(0);
  });

  it('from the Drive it shows the message and opens nothing', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded, refuseCreates), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Document' }));

    expect(await screen.findByText('Creating files here is not allowed.')).toBeTruthy();
    expect(screen.queryAllByRole('heading', { level: 1, name: 'Untitled Document' })).toHaveLength(0);
    expect(createsOf(recorded)).toHaveLength(1);
  });
});

describe('editing a Base by the server answer', () => {
  it('a new Base is editable at once and carries its template rows', async () => {
    let createdId = '';
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/assets') {
        createdId = (body as AssetResponse).id;
      }
      return body;
    };
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded, rewrite), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Base' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Name'), 'Edit Probe Base');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create Base' }));
    expect(await screen.findByDisplayValue('Kickoff & Scope Alignment')).toBeTruthy();
    expect(createdId).not.toBe('');

    let recordId = '';
    act(() => {
      recordId = addBaseRecord!(createdId, 'Probe row', 'Product');
    });
    expect(recordId).not.toBe('');
    expect(await screen.findByDisplayValue('Probe row')).toBeTruthy();
  });

  it('a viewer of a seeded Base is refused by the server role, not the context list', async () => {
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method !== 'GET' || req.path !== `/v1/workspace/assets/${ROADMAP_BASE_ID}`) return body;
      const one = body as AssetResponse;
      return { ...one, access: { ...one.access, role: 'viewer', canShare: false, canMove: false } };
    };
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded, rewrite), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    act(() => openWorkspaceAsset!(ROADMAP_BASE_ID));
    expect((await screen.findAllByText('Product Roadmap')).length).toBeGreaterThan(0);

    let recordId = 'unset';
    act(() => {
      recordId = addBaseRecord!(ROADMAP_BASE_ID, 'Should not land', 'Product');
    });
    expect(recordId).toBe('');
    expect(await screen.findByText('Read-only access')).toBeTruthy();
  });

  it('a Base whose read is refused later cannot be edited from the old answer', async () => {
    let refuse = false;
    const rewrite: DemoRewrite = (req, body) => {
      if (refuse && req.method === 'GET' && req.path === `/v1/workspace/assets/${ROADMAP_BASE_ID}`) {
        throw new ApiError({ status: 404, code: 'not_found', message: 'Not found.' });
      }
      return body;
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mountDrive(driveRuntime([], rewrite), { extra: <PersonaSwitcher />, client });
    await screen.findByText('Q4 Product Launch Plan');
    act(() => openWorkspaceAsset!(ROADMAP_BASE_ID));
    expect((await screen.findAllByText('Product Roadmap')).length).toBeGreaterThan(0);
    refuse = true;
    await act(() => client.invalidateQueries({ queryKey: ['workspace'] }));
    let recordId = 'unset';
    act(() => {
      recordId = addBaseRecord!(ROADMAP_BASE_ID, 'Should not land', 'Product');
    });
    expect(recordId).toBe('');
  });

  it('an editor by share link may edit the Base the link opened', async () => {
    const { assetId, token } = await createLinkedDoc('editor', 'members', {
      kind: 'base',
      title: 'Link base',
    });
    mountShareLink(JORDAN_ID, token, []);
    expect((await screen.findAllByRole('heading', { level: 1, name: 'Link base' })).length).toBeGreaterThan(0);

    let recordId = '';
    act(() => {
      recordId = addBaseRecord!(assetId, 'Link row', 'Product');
    });
    expect(recordId).not.toBe('');
  });
});

describe('opening by id', () => {
  it('openWorkspaceAsset opens a server file the context never held', async () => {
    const { assetId } = await createLinkedDoc('viewer');
    await grantJordan(assetId, 'viewer');
    mountAs(JORDAN_ID, []);
    act(() => openWorkspaceAsset!(assetId));
    expect((await screen.findAllByRole('heading', { level: 1, name: LINK_DOC })).length).toBeGreaterThan(0);
  });

  it('navigateToEntity opens by id and the server refusal shows not available', async () => {
    const { assetId } = await createLinkedDoc('viewer');
    mountAs(JORDAN_ID, []);
    act(() => navigateToEntity!('workspace', assetId));
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
  });
});

describe('prototype content store', () => {
  it('survives a person switch and returns to the seed after the demo reset', async () => {
    mountDrive(driveRuntime([]), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    expect(getAssetContent(LAUNCH_PLAN_ID)?.description).toBe(LAUNCH_PLAN_DESCRIPTION);

    setAssetContent(LAUNCH_PLAN_ID, { description: 'Changed in this session.' });
    setAssetContent('session-only-file', { description: 'Mine.' });
    act(() => switchToUser!(JORDAN_ID));
    expect(getAssetContent('session-only-file')?.description).toBe('Mine.');
    expect(getAssetContent(LAUNCH_PLAN_ID)?.description).toBe('Changed in this session.');

    act(() => resetDemoData!());
    expect(getAssetContent(LAUNCH_PLAN_ID)?.description).toBe(LAUNCH_PLAN_DESCRIPTION);
    expect(getAssetContent('session-only-file')).toBeUndefined();
  });

  it('a Form with no readable backing Base shows empty without an error', async () => {
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method !== 'GET' || !req.path.startsWith('/v1/workspace/assets/')) return body;
      if ((body as AssetResponse).kind === 'base') {
        throw new ApiError({ status: 403, code: 'access_denied', message: 'No Base access.' });
      }
      return body;
    };
    const recorded: RecordedRequest[] = [];
    mountWithProbe(recorded, rewrite);
    await screen.findByText('Q4 Product Launch Plan');

    let result: CreateFileResult | null = null;
    await act(async () => {
      result = await probeCreate!('form');
    });
    expect(result?.ok).toBe(true);
    const formId = (result as { asset: AssetResponse }).asset.id;
    expect(getAssetContent(formId)?.backingBaseId).toBeUndefined();
    expect(await screen.findByText(/Try a submission/)).toBeTruthy();
    expect(screen.queryAllByText(NOT_AVAILABLE)).toHaveLength(0);
  });
});

describe('linking a file to a project', () => {
  it('the saved link shows as a badge in the Drive list', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded), { extra: <PersonaSwitcher /> });
    await screen.findByText('Q4 Product Launch Plan');
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Document' }));
    await screen.findAllByRole('heading', { level: 1, name: 'Untitled Document' });

    await userEvent.click(screen.getByRole('button', { name: 'Link to Project' }));
    const dialog = await screen.findByRole('dialog', { name: /Link to Project/ });
    await userEvent.click(await within(dialog).findByRole('button', { name: /Q4 Launch/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));

    await userEvent.click(screen.getByRole('button', { name: 'My Drive' }));
    await waitFor(() => {
      const rows = screen.getAllByRole('row');
      const mine = rows.find((r) => (r.textContent ?? '').includes('Untitled Document'));
      if (!mine) throw new Error('created row not listed yet');
      expect(within(mine).getByText('Q4L')).toBeTruthy();
    });
  });
});
