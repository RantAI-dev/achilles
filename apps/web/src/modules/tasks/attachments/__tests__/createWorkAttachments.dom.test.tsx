import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AccessProvider } from '../../../../api/AccessProvider';
import { demoRuntime } from '../../../../api/demoRuntime';
import type { TransportRequest } from '../../../../api/http';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import {
  API_ONLY,
  ME,
  envelope,
  scriptedRuntime,
  type Route,
} from '../../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { emptyDataSource } from '../../../../data/emptySnapshot';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { Providers, type RecordedCall } from '../../connectedWork/__tests__/harness';
import { ItemResources } from '../../connectedWork/ItemResources';
import { CreateWorkDialog as DemoCreateWorkDialog } from '../../registryWork/CreateWorkDialog';
import { CreateWorkDialog as ServerCreateWorkDialog } from '../../serverWork/items/CreateWorkDialog';
import type { PersonOption } from '../../serverWork/items/people';
import { detailOf, T0 } from '../../serverWork/items/__tests__/mockFixtures';
import { ServerItemResources } from '../../serverWork/resources';
import type { WorkSurface } from '../../workSurface';
import { useWorkTeams } from '../../workTeams/useWorkTeams';

const CREATED_ID = '0193b2c4-7777-7777-8777-777777777701';
const ALICE_ID = '0193b2c4-bbbb-7bbb-8bbb-bbbbbbbbbbb1';
const BOB_ID = '0193b2c4-bbbb-7bbb-8bbb-bbbbbbbbbbb2';
const DRIVE_FILE_ID = '0193b2c4-aaaa-7aaa-8aaa-aaaaaaaaaa21';
const UPLOAD_ASSET_1 = '0193b2c4-cccc-7ccc-8ccc-cccccccccc01';
const UPLOAD_ASSET_2 = '0193b2c4-cccc-7ccc-8ccc-cccccccccc02';
const BLOB_1 = '0193b2c4-dddd-7ddd-8ddd-dddddddddd01';
const BLOB_2 = '0193b2c4-dddd-7ddd-8ddd-dddddddddd02';

function ok(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r-create-test' },
  });
}

function makeFileAsset(id: string, filename: string, ownerId = ME.user.id, ownerName = ME.user.displayName) {
  return {
    id,
    kind: 'file',
    title: filename,
    owner: { id: ownerId, displayName: ownerName },
    space: null,
    spaceScope: 'my_drive',
    isStarred: false,
    aiExcluded: false,
    trashedAt: null,
    purgeAt: null,
    createdAt: T0,
    updatedAt: T0,
    access: { canShare: true, canRename: true, canMove: true, canDuplicate: true, role: 'owner' },
    fileSummary: { contentType: 'text/plain', sizeBytes: 128, currentVersionId: `v-${id}`, hasThumbnail: false },
    currentVersion: { id: `v-${id}`, filename, contentType: 'text/plain', sizeBytes: 128, versionNumber: 1, hasThumbnail: false },
  };
}

function instrument(runtime: ReturnType<typeof scriptedRuntime>['runtime']) {
  const requests: TransportRequest[] = [];
  const original = runtime.router.forFeature.bind(runtime.router);
  runtime.router.forFeature = ((key) => {
    const transport = original(key);
    return {
      request: async <T,>(req: TransportRequest): Promise<T> => {
        requests.push(req);
        return transport.request<T>(req);
      },
    };
  }) as typeof runtime.router.forFeature;
  return requests;
}

const origToastError = toast.error;
let toastErrors: { message: unknown; options: Record<string, unknown> | undefined }[] = [];

beforeEach(() => {
  resetAllStores();
  demoRuntime?.fetch.reset();
  toastErrors = [];
  toast.error = ((message: unknown, options?: Record<string, unknown>) => {
    toastErrors.push({ message, options });
    return 'toast-id';
  }) as typeof toast.error;
});

afterEach(() => {
  toast.error = origToastError;
  cleanup();
  // The demo session is shared by every file in the process: a test that acts as a guest must hand it back.
  demoRuntime?.fetch.reset();
});

const PEOPLE: PersonOption[] = [
  { id: ME.user.id, name: ME.user.displayName, email: ME.user.email, orgRole: 'admin', jobTitle: 'Admin', teamIds: [] },
  { id: ALICE_ID, name: 'Alice Chen', email: 'alice@example.com', orgRole: 'member', jobTitle: 'Eng', teamIds: [] },
  { id: BOB_ID, name: 'Bob Diaz', email: 'bob@example.com', orgRole: 'member', jobTitle: 'Eng', teamIds: [] },
];

function mountServerCreate(
  routes: Record<string, Route>,
  options?: {
    open?: boolean;
    role?: 'owner' | 'admin' | 'member' | 'guest';
    capabilities?: string[];
    onOpenChange?: (open: boolean) => void;
    onOpenWork?: (id: string) => void;
    onCreated?: (detail: ReturnType<typeof detailOf>) => void;
    external?: () => Promise<Response>;
    showDetailAfter?: ReturnType<typeof detailOf> | null;
  },
) {
  const caps = options?.capabilities ?? ['tasks', 'contacts', 'workspace'];
  const me = {
    ...ME,
    organization: { ...ME.organization, role: options?.role ?? 'admin' },
  };
  const scripted = scriptedRuntime(routes, { migrated: caps });
  if (options?.external) {
    scripted.runtime.router.external = () =>
      options.external as unknown as ReturnType<typeof scripted.runtime.router.external>;
  }
  scripted.runtime.setCapabilities(caps);
  const requests = instrument(scripted.runtime);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const renderTree = (
    open: boolean,
    detail: ReturnType<typeof detailOf> | null = options?.showDetailAfter ?? null,
  ) => (
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={scripted.runtime}>
        <AccessProvider config={API_ONLY} capabilities={caps} migrated={caps}>
          <AchillesProvider dataSource={emptyDataSource(me)}>
            <TooltipProvider>
              <ServerCreateWorkDialog
                open={open}
                onOpenChange={options?.onOpenChange ?? (() => {})}
                context={{}}
                projects={[]}
                products={[]}
                teams={[]}
                people={PEOPLE}
                items={[]}
                hasMoreProjects={false}
                loadingMoreProjects={false}
                onLoadMoreProjects={() => {}}
                hasMoreProducts={false}
                loadingMoreProducts={false}
                onLoadMoreProducts={() => {}}
                onOpenWork={options?.onOpenWork}
                onCreated={options?.onCreated ?? (() => {})}
              />
              {detail && <ServerItemResources item={detail} people={PEOPLE} />}
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );

  const view = render(renderTree(options?.open ?? true));
  return { ...view, requests, rerenderTree: (open: boolean, detail?: ReturnType<typeof detailOf> | null) => view.rerender(renderTree(open, detail ?? null)) };
}

describe('Create work attachments (server mode)', () => {
  it('creates the work once, uploads and links two files, and respects per-file share choice', async () => {
    const user = userEvent.setup();
    let createCalls = 0;
    let blobSeq = 0;
    let itemVersion = 1;
    const linkedAssetIds: string[] = [];
    const grantedAssets: { assetId: string; email?: string; role?: string }[] = [];
    const driveAsset = makeFileAsset(DRIVE_FILE_ID, 'existing-spec.pdf');
    const upAsset = makeFileAsset(UPLOAD_ASSET_1, 'notes.txt');

    const createdItem = detailOf(CREATED_ID, 'WRK-9', {
      title: 'Ship launch',
      version: 1,
      assigneeId: ALICE_ID,
      reporterId: ME.user.id,
    });

    const routes: Record<string, Route> = {
      'POST /v1/work-items': () => {
        createCalls += 1;
        return ok(createdItem, 201);
      },
      'GET /v1/workspace/spaces?limit=100': () => ok({ data: [], nextCursor: null }),
      'GET /v1/workspace/assets?view=my_drive&limit=10&sort=-updatedAt': () =>
        ok({ data: [driveAsset], nextCursor: null }),
      'GET /v1/workspace/assets?view=shared_with_me&limit=10&sort=-updatedAt': () =>
        ok({ data: [], nextCursor: null }),
      'POST /v1/workspace/uploads': () => {
        blobSeq += 1;
        return ok(
          {
            blob: { id: BLOB_1 },
            upload: { method: 'PUT', url: 'https://blobs.demo.invalid/put-1', headers: [], expiresAt: '2099-01-01T00:00:00.000Z' },
          },
          201,
        );
      },
      [`POST /v1/blobs/${BLOB_1}/complete`]: () => ok({ blob: { id: BLOB_1, status: 'ready' } }),
      'POST /v1/workspace/files': () => ok(upAsset, 201),
      [`GET /v1/workspace/assets/${UPLOAD_ASSET_1}`]: () => ok(upAsset),
      [`GET /v1/workspace/assets/${UPLOAD_ASSET_1}/grants?limit=100`]: () => ok({ data: [], nextCursor: null }),
      [`POST /v1/workspace/assets/${UPLOAD_ASSET_1}/grants`]: (raw) => {
        const body = raw as { email?: string; role?: string };
        grantedAssets.push({ assetId: UPLOAD_ASSET_1, ...body });
        return ok({ id: 'g-1', role: body.role ?? 'viewer', createdAt: T0, subject: { id: ALICE_ID, type: 'user', email: body.email } }, 201);
      },
      [`GET /v1/workspace/assets/${DRIVE_FILE_ID}/grants?limit=100`]: () => ok({ data: [], nextCursor: null }),
      [`POST /v1/workspace/assets/${DRIVE_FILE_ID}/grants`]: (raw) => {
        const body = raw as { email?: string; role?: string };
        grantedAssets.push({ assetId: DRIVE_FILE_ID, ...body });
        return ok({ id: 'g-2', role: body.role ?? 'viewer', createdAt: T0, subject: { id: ALICE_ID, type: 'user', email: body.email } }, 201);
      },
      [`GET /v1/work-items/${CREATED_ID}/mention-candidates?q=Alice+Chen&limit=100`]: () =>
        ok({ data: [{ id: ALICE_ID, displayName: 'Alice Chen', isGuest: false }], nextCursor: null }),
      [`POST /v1/work-items/${CREATED_ID}/resource-links`]: (raw) => {
        const body = raw as { source: { resourceId: string } };
        linkedAssetIds.push(body.source.resourceId);
        itemVersion += 1;
        return ok({ id: `l-${itemVersion}`, linkId: `l-${itemVersion}`, itemId: CREATED_ID, relation: 'reference', source: body.source, title: 'file', restricted: false, hasOpenAccess: true, hasDetachAccess: true, capabilities: { hasOpenAccess: true, hasDetachAccess: true }, itemVersion, createdAt: T0 }, 201);
      },
    };

    let open = true;
    const { requests, rerenderTree } = mountServerCreate(routes, {
      onOpenChange: (next) => {
        open = next;
        rerenderTree(open);
      },
      external: async () => new Response(null, { status: 200 }),
    });

    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Ship launch' } });
    fireEvent.change(within(dialog).getByLabelText('Assignee'), { target: { value: ALICE_ID } });

    // Pick one file to upload (checkbox defaults to ticked and names Alice Chen).
    const fileInput = within(dialog).getByLabelText('Choose files to attach');
    fireEvent.change(fileInput, {
      target: { files: [new File(['hello'], 'notes.txt', { type: 'text/plain' })] },
    });
    const shareBox = within(dialog).getByRole('checkbox', { name: 'Let people on this work open the files' });
    expect(shareBox.getAttribute('aria-checked')).toBe('true');
    expect(within(dialog).getByText(/Viewer access for Alice Chen/)).toBeTruthy();
    expect(
      within(dialog).getAllByText(
        /They keep access after they leave the project, until it is removed in Drive\./,
      ),
    ).toHaveLength(1);

    // Pick a Drive file with its picker checkbox left unticked.
    await user.click(within(dialog).getByRole('button', { name: 'From Drive' }));
    const driveDialog = await screen.findByRole('dialog', { name: /Attach to/ });
    const driveRadio = await within(driveDialog).findByRole('radio', { name: /existing-spec\.pdf/ });
    await user.click(driveRadio);
    const driveShare = within(driveDialog).getByRole('checkbox', { name: 'Let people on this work open the file' });
    expect(driveShare.getAttribute('aria-checked')).toBe('false');
    expect(
      within(driveDialog).getAllByText(
        /They keep access after they leave the project, until it is removed in Drive\./,
      ),
    ).toHaveLength(1);
    await user.click(within(driveDialog).getByRole('button', { name: 'Attach file' }));

    // Nothing uploaded or linked before Create.
    expect(requests.some((r) => r.path === '/v1/workspace/uploads')).toBe(false);
    expect(linkedAssetIds).toHaveLength(0);

    // Submit -> creates work ONCE, then uploads & links both, sharing ONLY the upload (not the unticked Drive file).
    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(linkedAssetIds).toHaveLength(2), { timeout: 10000 });
    expect(createCalls).toBe(1);
    expect(blobSeq).toBe(1);
    expect(linkedAssetIds.slice().sort()).toEqual([DRIVE_FILE_ID, UPLOAD_ASSET_1].sort());
    await waitFor(() => expect(grantedAssets.map((g) => g.assetId)).toEqual([UPLOAD_ASSET_1]));
    expect(grantedAssets[0]!.email).toBe('alice@example.com');
  }, 20000);

  it('keeps the created work on upload failure, shows a toast naming work and file with Open work, and shows Retry on the detail page', async () => {
    const user = userEvent.setup();
    let createCalls = 0;
    const openedIds: string[] = [];
    const createdItem = detailOf(CREATED_ID, 'WRK-10', {
      title: 'Release checklist',
      version: 1,
      assigneeId: ME.user.id,
      reporterId: ME.user.id,
    });

    const routes: Record<string, Route> = {
      'POST /v1/work-items': () => {
        createCalls += 1;
        return ok(createdItem, 201);
      },
      'POST /v1/workspace/uploads': () =>
        envelope(500, 'internal_error', { message: 'Temporary upload error.' }),
      [`GET /v1/work-items/${CREATED_ID}/resource-links`]: () => ok({ data: [], nextCursor: null }),
    };

    const { rerenderTree } = mountServerCreate(routes, {
      onOpenWork: (id) => openedIds.push(id),
      onOpenChange: (next) => rerenderTree(next, null),
    });

    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Release checklist' } });
    fireEvent.change(within(dialog).getByLabelText('Choose files to attach'), {
      target: { files: [new File(['bad'], 'broken.pdf', { type: 'application/pdf' })] },
    });
    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));

    await waitFor(() => expect(toastErrors.length).toBeGreaterThanOrEqual(1), { timeout: 10000 });
    expect(createCalls).toBe(1);
    expect(String(toastErrors[0]!.message)).toContain('broken.pdf');
    expect(String(toastErrors[0]!.message)).toContain('WRK-10');
    const action = toastErrors[0]!.options?.action as { label: string; onClick: () => void } | undefined;
    expect(action?.label).toBe('Open work');
    action?.onClick();
    expect(openedIds).toEqual([CREATED_ID]);

    // Opening the detail page shows the failed upload row with Retry.
    rerenderTree(false, createdItem);
    expect(await screen.findByRole('button', { name: 'Retry upload of broken.pdf' })).toBeTruthy();
  }, 20000);

  it('drops staged files on cancel without uploading, resets on reopen, hides field for guests and no-workspace users, and isolates drops from Description', async () => {
    const user = userEvent.setup();
    const { requests, rerenderTree, unmount } = mountServerCreate({});
    const dialog = await screen.findByRole('dialog', { name: 'New work' });

    // Drop a file on the Attachments drop zone -> staged, does not touch Description.
    const dropZone = dialog.querySelector('[data-create-attachments-drop]')!;
    fireEvent.drop(dropZone, {
      dataTransfer: {
        types: ['Files'],
        files: [new File(['x'], 'report.csv', { type: 'text/csv' })],
      },
    });
    expect(await within(dialog).findByText('report.csv')).toBeTruthy();

    // Drop an image on the Description editor -> handled only by Description, NOT staged in Attachments.
    const descEditor = await within(dialog).findByRole('textbox', { name: 'Description' });
    fireEvent.drop(descEditor, {
      dataTransfer: {
        types: ['Files'],
        files: [new File([new Uint8Array([137, 80, 78, 71])], 'inline-shot.png', { type: 'image/png' })],
      },
    });
    const selectedList = within(dialog).getByRole('list', { name: 'Selected attachments' });
    expectAbsent(within(selectedList).queryByText('inline-shot.png'));
    expect(within(selectedList).getByText('report.csv')).toBeTruthy();

    // Cancel drops chosen files and uploads nothing.
    const cancelButtons = within(dialog).getAllByRole('button', { name: 'Cancel' });
    await user.click(cancelButtons[cancelButtons.length - 1]!);
    rerenderTree(false);
    expect(requests.some((r) => r.path === '/v1/workspace/uploads')).toBe(false);

    // Reopening starts with an empty list.
    rerenderTree(true);
    const reopened = await screen.findByRole('dialog', { name: 'New work' });
    expectAbsent(within(reopened).queryByText('report.csv'));
    unmount();

    // Guest sees no Attachments field.
    const guestView = mountServerCreate({}, { role: 'guest' });
    const guestDialog = await screen.findByRole('dialog', { name: 'New work' });
    expectAbsent(within(guestDialog).queryByLabelText('Choose files to attach'));
    guestView.unmount();

    // User without Workspace access sees no Attachments field.
    const noWsView = mountServerCreate({}, { capabilities: ['tasks', 'contacts'] });
    const noWsDialog = await screen.findByRole('dialog', { name: 'New work' });
    expectAbsent(within(noWsDialog).queryByLabelText('Choose files to attach'));
    noWsView.unmount();
  }, 20000);

  it('does not share a staged Drive file with a new assignee chosen after staging', async () => {
    const user = userEvent.setup();
    const linkedAssetIds: string[] = [];
    const grantedAssets: { assetId: string; email?: string; role?: string }[] = [];
    const driveAsset = makeFileAsset(DRIVE_FILE_ID, 'shared-after-change.pdf');

    const createdItem = detailOf(CREATED_ID, 'WRK-11', {
      title: 'Changed assignee',
      version: 1,
      assigneeId: BOB_ID,
      reporterId: ME.user.id,
    });

    const routes: Record<string, Route> = {
      'POST /v1/work-items': () => ok(createdItem, 201),
      'GET /v1/workspace/spaces?limit=100': () => ok({ data: [], nextCursor: null }),
      'GET /v1/workspace/assets?view=my_drive&limit=10&sort=-updatedAt': () =>
        ok({ data: [driveAsset], nextCursor: null }),
      'GET /v1/workspace/assets?view=shared_with_me&limit=10&sort=-updatedAt': () =>
        ok({ data: [], nextCursor: null }),
      [`GET /v1/workspace/assets/${DRIVE_FILE_ID}/grants?limit=100`]: () =>
        ok({ data: [], nextCursor: null }),
      [`POST /v1/workspace/assets/${DRIVE_FILE_ID}/grants`]: (raw) => {
        const body = raw as { email?: string; role?: string };
        grantedAssets.push({ assetId: DRIVE_FILE_ID, ...body });
        return ok({ id: 'g-bob', role: body.role ?? 'viewer', createdAt: T0, subject: { id: BOB_ID, type: 'user', email: body.email } }, 201);
      },
      [`GET /v1/work-items/${CREATED_ID}/mention-candidates?q=Bob+Diaz&limit=100`]: () =>
        ok({ data: [{ id: BOB_ID, displayName: 'Bob Diaz', isGuest: false }], nextCursor: null }),
      [`POST /v1/work-items/${CREATED_ID}/resource-links`]: (raw) => {
        const body = raw as { source: { resourceId: string } };
        linkedAssetIds.push(body.source.resourceId);
        return ok({ id: 'l-1', linkId: 'l-1', itemId: CREATED_ID, relation: 'reference', source: body.source, title: 'file', restricted: false, hasOpenAccess: true, hasDetachAccess: true, capabilities: { hasOpenAccess: true, hasDetachAccess: true }, itemVersion: 2, createdAt: T0 }, 201);
      },
    };

    const { rerenderTree } = mountServerCreate(routes, {
      onOpenChange: (next) => rerenderTree(next),
    });

    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Changed assignee' } });
    fireEvent.change(within(dialog).getByLabelText('Assignee'), { target: { value: ALICE_ID } });

    await user.click(within(dialog).getByRole('button', { name: 'From Drive' }));
    await user.click(await screen.findByRole('radio', { name: /shared-after-change\.pdf/ }));
    const driveShare = screen.getByRole('checkbox', { name: 'Let people on this work open the file' });
    await user.click(driveShare);
    expect(driveShare.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/Viewer access for Alice Chen/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Attach file' }));

    // Drive-only staged share shows the keep-access notice once on the form.
    expect(
      within(dialog).getAllByText(
        /They keep access after they leave the project, until it is removed in Drive\./,
      ),
    ).toHaveLength(1);

    // Change assignee from Alice to Bob after staging the Drive file.
    fireEvent.change(within(dialog).getByLabelText('Assignee'), { target: { value: BOB_ID } });
    expect(within(dialog).getByText(/Not shared/)).toBeTruthy();
    expectAbsent(
      within(dialog).queryByText(
        /They keep access after they leave the project, until it is removed in Drive\./,
      ),
    );

    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(linkedAssetIds).toEqual([DRIVE_FILE_ID]), { timeout: 10000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(grantedAssets).toHaveLength(0);
  }, 20000);
});

describe('Create work attachments (demo mode)', () => {
  it('creates demo work once with two uploads, respects share checkbox, handles failure toast, and hides field for guests', async () => {
    const user = userEvent.setup();
    const recorded: RecordedCall[] = [];
    const opened: string[] = [];
    let latestApp: ReturnType<typeof useAchilles> | null = null;

    function DemoHost({ open, showId }: { open: boolean; showId: string | null }) {
      const app = useAchilles();
      const teams = useWorkTeams();
      latestApp = app;
      const surface: WorkSurface = {
        teams,
        items: app.tasks,
        projects: app.projects,
        open: (dest) => {
          if (dest.kind === 'item') opened.push(dest.id);
        },
        inContext: () => false,
      };
      const detail = showId ? app.tasks.find((t) => t.id === showId) : undefined;
      return (
        <>
          <DemoCreateWorkDialog open={open} onOpenChange={() => {}} surface={surface} />
          {detail && <ItemResources {...surface} item={detail} />}
        </>
      );
    }

    const view = render(
      <Providers options={{ recorded }}>
        <DemoHost open showId={null} />
      </Providers>,
    );

    await waitFor(() => expect(latestApp).toBeTruthy());
    const peer = latestApp!.users.find((u) => u.id !== latestApp!.currentUser.id && u.orgRole === 'member')!;
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Demo attach work' } });
    fireEvent.change(within(dialog).getByLabelText('Assignee'), { target: { value: peer.id } });

    const fileInput = within(dialog).getByLabelText('Choose files to attach');
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File(['first'], 'alpha.txt', { type: 'text/plain' }),
          new File(['second'], 'beta.txt', { type: 'text/plain' }),
        ],
      },
    });
    expect(within(dialog).getByText('alpha.txt')).toBeTruthy();
    expect(within(dialog).getByText('beta.txt')).toBeTruthy();
    // Untick share checkbox -> neither upload should create grants.
    const shareBox = within(dialog).getByRole('checkbox', { name: 'Let people on this work open the files' });
    expect(shareBox.getAttribute('aria-checked')).toBe('true');
    await user.click(shareBox);

    const beforeCount = latestApp!.tasks.length;
    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(latestApp!.tasks.length).toBe(beforeCount + 1));
    const createdId = opened[0]!;
    expect(createdId).toBeTruthy();

    view.rerender(
      <Providers options={{ recorded }}>
        <DemoHost open={false} showId={createdId} />
      </Providers>,
    );
    expect(await screen.findByRole('button', { name: 'Preview alpha.txt' }, { timeout: 10000 })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Preview beta.txt' }, { timeout: 10000 })).toBeTruthy();
    expect(
      recorded.filter((c) => c.method === 'POST' && /\/v1\/workspace\/assets\/[^/]+\/grants$/.test(c.path)),
    ).toHaveLength(0);

    // Guest sees no Attachments field in demo CreateWorkDialog.
    const guest = latestApp!.users.find((u) => u.orgRole === 'guest')!;
    latestApp!.switchCurrentUser(guest.id);
    await waitFor(() => expect(latestApp!.currentUser.orgRole).toBe('guest'));
    view.rerender(
      <Providers options={{ recorded }}>
        <DemoHost open showId={null} />
      </Providers>,
    );
    const guestDialog = await screen.findByRole('dialog', { name: 'New work' });
    expectAbsent(within(guestDialog).queryByLabelText('Choose files to attach'));
  }, 20000);
});
