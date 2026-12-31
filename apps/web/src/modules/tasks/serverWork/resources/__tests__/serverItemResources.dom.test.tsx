import { expectAbsent } from '../../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { AccessProvider } from '../../../../../api/AccessProvider';
import type { TransportRequest } from '../../../../../api/http';
import { RuntimeProvider } from '../../../../../api/RuntimeProvider';
import {
  API_ONLY,
  ME,
  envelope,
  scriptedRuntime,
  type Route,
} from '../../../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../../../components/ui/tooltip';
import { emptyDataSource } from '../../../../../data/emptySnapshot';
import { getChatNavSnapshot } from '../../../../chat/state/chatNav';
import { getChatMessageFocusSnapshot } from '../../../../chat/state/chatMessageNav';
import { getMeetingsNavSnapshot } from '../../../../meetings/state/meetingsNav';
import { getMeetingActionFocusSnapshot } from '../../../../meetings/state/meetingActionFocus';
import { useCalendarUiStore } from '../../../../../store/calendarUiStore';
import { AchillesProvider, useAchilles } from '../../../../../store/AchillesContext';
import { resetAllStores } from '../../../../../store/resetRegistry';
import type { PersonOption } from '../../items/people';
import { WorkDetailBody } from '../../items/WorkDetailBody';
import { detailOf, T0 } from '../../items/__tests__/mockFixtures';
import { ServerItemResources, ServerItemResourcesProvider } from '..';

const ITEM_ID = '0193b2c4-6666-7666-8666-666666666662';
const CONV_ID = '0193b2c4-4444-7444-8444-444444444401';
const MTG_ID = '0193b2c4-5555-7555-8555-555555555501';
const RESTRICTED_ID = '0193b2c4-8888-7888-8888-888888888888';

function ok(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r-test' },
  });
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

let latestApp: ReturnType<typeof useAchilles> | null = null;

function Probe() {
  latestApp = useAchilles();
  return null;
}

function mountResources(
  ui: ReactNode,
  routes: Record<string, Route>,
  options?: {
    item?: ReturnType<typeof detailOf>;
    people?: PersonOption[];
    external?: () => Promise<Response>;
  },
) {
  const scripted = scriptedRuntime(routes, {
    migrated: ['tasks', 'contacts', 'chat', 'meetings', 'calendar', 'workspace', 'mail'],
  });
  if (options?.external) {
    scripted.runtime.router.external = () =>
      options.external as unknown as ReturnType<typeof scripted.runtime.router.external>;
  }
  scripted.runtime.setCapabilities(['tasks', 'contacts', 'chat', 'meetings', 'calendar', 'workspace', 'mail']);
  const requests = instrument(scripted.runtime);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={scripted.runtime}>
        <AccessProvider
          config={API_ONLY}
          capabilities={['tasks', 'contacts', 'chat', 'meetings', 'calendar', 'workspace', 'mail']}
          migrated={['tasks', 'contacts', 'chat', 'meetings', 'calendar', 'workspace', 'mail']}
        >
          <AchillesProvider dataSource={emptyDataSource(ME)}>
            <TooltipProvider>
              <ServerItemResources
                item={options?.item ?? detailOf(ITEM_ID, 'WRK-2', { version: 3 })}
                people={options?.people}
              />
              <Probe />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  return { ...view, scripted, requests, queryClient };
}

function linkRow(overrides: Record<string, unknown>) {
  return {
    id: 'l-1',
    linkId: 'l-1',
    itemId: ITEM_ID,
    relation: 'reference',
    source: {
      sourceModule: 'meetings',
      resourceType: 'meeting',
      resourceId: MTG_ID,
      partType: 'action_item',
      partId: 'act-1',
      revisionId: null,
    },
    title: 'Launch sync',
    restricted: false,
    hasOpenAccess: true,
    hasDetachAccess: true,
    capabilities: { hasOpenAccess: true, hasDetachAccess: true },
    itemVersion: 3,
    createdAt: T0,
    ...overrides,
  };
}

const ORIGIN_CHAT = linkRow({
  id: 'l-origin',
  linkId: 'l-origin',
  relation: 'origin',
  source: {
    sourceModule: 'chat',
    resourceType: 'channel',
    resourceId: CONV_ID,
    partType: 'message',
    partId: 'msg-1',
    revisionId: null,
  },
  title: 'Product Team',
  hasDetachAccess: false,
  capabilities: { hasOpenAccess: true, hasDetachAccess: false },
});

const RESTRICTED_ORIGIN = {
  id: null,
  linkId: null,
  itemId: ITEM_ID,
  relation: 'origin',
  // The server sends nulls for a restricted origin; the marker must ignore any metadata anyway.
  source: {
    sourceModule: 'workspace',
    resourceType: 'document',
    resourceId: RESTRICTED_ID,
    partType: null,
    partId: null,
    revisionId: null,
  },
  title: 'Secret restricted title',
  restricted: true,
  hasOpenAccess: false,
  hasDetachAccess: false,
  capabilities: { hasOpenAccess: false, hasDetachAccess: false },
  itemVersion: 3,
  createdAt: T0,
};

/** The answer to whether a person on the item can open it. */
const canOpen = (name: string, id: string | null): Record<string, Route> => ({
  [`GET /v1/work-items/${ITEM_ID}/mention-candidates?q=${encodeURIComponent(name).replaceAll('%20', '+')}&limit=100`]: () =>
    ok({ data: id ? [{ id, displayName: name, isGuest: false }] : [], nextCursor: null }),
});

const LIST_PATH = `GET /v1/work-items/${ITEM_ID}/resource-links`;
const DELETE_PATH = `DELETE /v1/work-items/${ITEM_ID}/resource-links/l-1?expectedVersion=3`;

beforeEach(() => {
  resetAllStores();
  latestApp = null;
  window.history.replaceState(null, '', '/tasks');
});

afterEach(() => cleanup());

describe('Server Work item resources', () => {
  it('shows restricted origin markers without metadata, opens sources, and only unlinks authorized non-origin references', async () => {
    const user = userEvent.setup();
    let rows = [ORIGIN_CHAT, linkRow({}), RESTRICTED_ORIGIN];
    const routes: Record<string, Route> = {
      [LIST_PATH]: () => ok({ data: rows, nextCursor: null }),
      [DELETE_PATH]: () => {
        rows = rows.filter((row) => row.id !== 'l-1');
        return new Response(null, { status: 204 });
      },
    };
    const { container, requests } = mountResources(null, routes);

    expect(await screen.findByText('Product Team')).toBeTruthy();
    expect(screen.getByText('Launch sync')).toBeTruthy();
    expect(screen.getByText('Restricted source')).toBeTruthy();
    expect(container.innerHTML).not.toContain(RESTRICTED_ID);
    expect(container.innerHTML).not.toContain('Secret restricted title');
    expectAbsent(screen.queryByRole('button', { name: /Open original Secret/ }));
    expectAbsent(screen.queryByRole('button', { name: 'Unlink Product Team' }));
    expectAbsent(screen.queryByRole('button', { name: 'Unlink Restricted source' }));
    expect(screen.getAllByRole('button', { name: /^Unlink / })).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Open original Product Team' }));
    expect(latestApp!.activeModule).toBe('chat');
    expect(getChatNavSnapshot().activeConversationId).toBe(CONV_ID);
    expect(getChatMessageFocusSnapshot()).toMatchObject({
      conversationId: CONV_ID,
      messageId: 'msg-1',
    });
    await user.click(screen.getByRole('button', { name: 'Open original Launch sync' }));
    expect(latestApp!.activeModule).toBe('meetings');
    expect(getMeetingsNavSnapshot().activeMeetingId).toBe(MTG_ID);
    expect(getMeetingActionFocusSnapshot()).toMatchObject({
      meetingId: MTG_ID,
      actionItemId: 'act-1',
    });

    await user.click(screen.getByRole('button', { name: 'Unlink Launch sync' }));
    await waitFor(() => expectAbsent(screen.queryByText('Launch sync')));
    expect(screen.getByText('Product Team')).toBeTruthy();
    expect(screen.getByText('Restricted source')).toBeTruthy();
    expect(screen.getByText(/Reference removed/)).toBeTruthy();

    const deletes = requests.filter((request) => request.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.path).toBe(
      `/v1/work-items/${ITEM_ID}/resource-links/l-1?expectedVersion=3`
    );
    expect(
      requests
        .filter((request) => request.method === 'DELETE')
        .every((request) => request.path.startsWith(`/v1/work-items/${ITEM_ID}/resource-links`))
    ).toBe(true);
    expect(requests.filter((request) => request.method === 'GET').length).toBeGreaterThanOrEqual(2);
  }, 20000);

  it('focuses a Calendar event, opens exact Workspace assets and labels container-only or unavailable targets', async () => {
    const user = userEvent.setup();
    const CAL_ID = '0193b2c4-9999-7999-8999-999999999991';
    const DOC_ID = '0193b2c4-9999-7999-8999-999999999992';
    const BLOCK_ID = 'block-1';
    const rows = [
      linkRow({
        id: 'l-cal',
        linkId: 'l-cal',
        source: {
          sourceModule: 'calendar',
          resourceType: 'event',
          resourceId: CAL_ID,
          partType: null,
          partId: null,
          revisionId: null,
        },
        title: 'Launch review',
      }),
      linkRow({
        id: 'l-doc',
        linkId: 'l-doc',
        source: {
          sourceModule: 'workspace',
          resourceType: 'document',
          resourceId: DOC_ID,
          partType: null,
          partId: null,
          revisionId: null,
        },
        title: 'Launch brief',
      }),
      linkRow({
        id: 'l-block',
        linkId: 'l-block',
        source: {
          sourceModule: 'workspace',
          resourceType: 'document',
          resourceId: DOC_ID,
          partType: 'block',
          partId: BLOCK_ID,
          revisionId: null,
        },
        title: 'Launch brief block',
      }),
      linkRow({
        id: 'l-mail',
        linkId: 'l-mail',
        source: {
          sourceModule: 'mail',
          resourceType: 'thread',
          resourceId: 'thread-1',
          partType: null,
          partId: null,
          revisionId: null,
        },
        title: 'Launch mail',
      }),
      linkRow({
        id: 'l-hidden',
        linkId: 'l-hidden',
        hasOpenAccess: false,
        source: {
          sourceModule: 'meetings',
          resourceType: 'meeting',
          resourceId: MTG_ID,
          partType: null,
          partId: null,
          revisionId: null,
        },
        title: 'Hidden meeting',
      }),
    ];
    mountResources(null, {
      [LIST_PATH]: () => ok({ data: rows, nextCursor: null }),
    });
    expect(await screen.findByText('Launch review')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Open original Launch review' }));
    expect(latestApp!.activeModule).toBe('calendar');
    expect(useCalendarUiStore.getState().focusEvent).toEqual({ id: CAL_ID, parentId: null });

    await user.click(screen.getByRole('button', { name: 'Open original Launch brief' }));
    expect(latestApp!.activeModule).toBe('workspace');
    expect(latestApp!.activeAssetId).toBe(DOC_ID);

    const container = screen.getByRole('button', { name: 'Open document Launch brief block' });
    expect(container.getAttribute('title')).toContain('latest version');
    await user.click(container);
    expect(latestApp!.activeAssetId).toBe(DOC_ID);

    expectAbsent(screen.queryByRole('button', { name: /Open original Launch mail/ }));
    expect(screen.getByRole('button', { name: 'Open Mail Launch mail' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /Open .*Hidden meeting/ }));
  }, 20000);

  it('denies navigation to a source whose module is hidden for the viewer', async () => {
    const routes: Record<string, Route> = {
      [LIST_PATH]: () => ok({ data: [ORIGIN_CHAT], nextCursor: null }),
    };
    const scripted = scriptedRuntime(routes, { migrated: ['tasks'] });
    scripted.runtime.setCapabilities(['tasks']);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider runtime={scripted.runtime}>
          <AccessProvider config={API_ONLY} capabilities={['tasks']} migrated={['tasks']}>
            <AchillesProvider dataSource={emptyDataSource(ME)}>
              <TooltipProvider>
                <ServerItemResources item={detailOf(ITEM_ID, 'WRK-2', { version: 3 })} />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    expect(await screen.findByText('Product Team')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /Open original Product Team/ }));
  }, 20000);

  it('reloads on a version conflict and shows a clear error without removing the reference', async () => {
    const user = userEvent.setup();
    const routes: Record<string, Route> = {
      [LIST_PATH]: () => ok({ data: [linkRow({})], nextCursor: null }),
      [DELETE_PATH]: () =>
        envelope(409, 'conflict', { message: 'The work item changed. Reload and try again.' }),
    };
    const { requests } = mountResources(null, routes);
    expect(await screen.findByText('Launch sync')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Unlink Launch sync' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The work item changed. Reload and try again.');
    expect(alert.textContent).toContain('Latest versions were loaded');
    expect(screen.getByText('Launch sync')).toBeTruthy();
    expect(requests.filter((request) => request.method === 'GET').length).toBeGreaterThanOrEqual(2);
  }, 20000);

  it('attaches from Drive with search, respects share permission and preserves existing roles without downgrading', async () => {
    const user = userEvent.setup();
    const FILE_SHAREABLE = '0193b2c4-aaaa-7aaa-8aaa-aaaaaaaaaaa1';
    const FILE_READONLY = '0193b2c4-aaaa-7aaa-8aaa-aaaaaaaaaaa2';
    const ALICE_ID = '0193b2c4-bbbb-7bbb-8bbb-bbbbbbbbbbb1';
    const DAN_ID = '0193b2c4-bbbb-7bbb-8bbb-bbbbbbbbbbb4';
    const BOB_ID = '0193b2c4-bbbb-7bbb-8bbb-bbbbbbbbbbb2';
    const CAROL_ID = '0193b2c4-bbbb-7bbb-8bbb-bbbbbbbbbbb3';

    const assetShareable = {
      id: FILE_SHAREABLE,
      kind: 'file',
      title: 'demo-clip.mp4',
      owner: { id: ME.user.id, displayName: ME.user.displayName },
      space: null,
      spaceScope: 'my_drive',
      isStarred: false,
      aiExcluded: false,
      trashedAt: null,
      purgeAt: null,
      createdAt: T0,
      updatedAt: T0,
      access: { canShare: true, canRename: true, canMove: true, canDuplicate: true, role: 'owner' },
      fileSummary: { contentType: 'video/mp4', sizeBytes: 4096, currentVersionId: 'v-1', hasThumbnail: false },
      currentVersion: { id: 'v-1', filename: 'demo-clip.mp4', contentType: 'video/mp4', sizeBytes: 4096, versionNumber: 1, hasThumbnail: false },
    };
    const assetReadOnly = {
      ...assetShareable,
      id: FILE_READONLY,
      title: 'shared-readonly.pdf',
      owner: { id: ALICE_ID, displayName: 'Alice' },
      spaceScope: 'my_drive',
      access: { canShare: false, canRename: false, canMove: false, canDuplicate: false, role: 'viewer' },
      fileSummary: { contentType: 'application/pdf', sizeBytes: 2048, currentVersionId: 'v-2', hasThumbnail: false },
      currentVersion: { id: 'v-2', filename: 'shared-readonly.pdf', contentType: 'application/pdf', sizeBytes: 2048, versionNumber: 1, hasThumbnail: false },
    };

    let rows: Record<string, unknown>[] = [];
    const granted: { email?: string; role?: string }[] = [];
    const people: PersonOption[] = [
      { id: ME.user.id, name: ME.user.displayName, email: ME.user.email, orgRole: 'admin', jobTitle: 'Admin', teamIds: [] },
      { id: ALICE_ID, name: 'Alice Chen', email: 'alice@example.com', orgRole: 'member', jobTitle: 'Eng', teamIds: [] },
      { id: BOB_ID, name: 'Bob Kim', email: 'bob@example.com', orgRole: 'member', jobTitle: 'PM', teamIds: [] },
      { id: CAROL_ID, name: 'Carol Diaz', email: 'carol@example.com', orgRole: 'member', jobTitle: 'QA', teamIds: [] },
      { id: DAN_ID, name: 'Dan Roe', email: 'dan@example.com', orgRole: 'member', jobTitle: 'QA', teamIds: [] },
    ];
    const item = detailOf(ITEM_ID, 'WRK-2', {
      version: 3,
      assigneeId: ALICE_ID,
      reporterId: BOB_ID,
      watcherIds: [CAROL_ID, DAN_ID],
    });

    const routes: Record<string, Route> = {
      ...canOpen('Alice Chen', ALICE_ID),
      ...canOpen('Bob Kim', BOB_ID),
      ...canOpen('Carol Diaz', CAROL_ID),
      // Dan still watches the item but lost access to it.
      ...canOpen('Dan Roe', null),
      [LIST_PATH]: () => ok({ data: rows, nextCursor: null }),
      'GET /v1/workspace/spaces?limit=100': () => ok({ data: [], nextCursor: null }),
      'GET /v1/workspace/assets?view=my_drive&limit=10&sort=-updatedAt': () =>
        ok({ data: [assetShareable], nextCursor: null }),
      'GET /v1/workspace/assets?view=shared_with_me&limit=10&sort=-updatedAt': () =>
        ok({ data: [assetReadOnly], nextCursor: null }),
      [`GET /v1/workspace/assets/${FILE_SHAREABLE}`]: () => ok(assetShareable),
      [`GET /v1/workspace/assets/${FILE_SHAREABLE}/grants?limit=100`]: () =>
        ok({
          data: [
            {
              id: 'g-1',
              role: 'editor',
              createdAt: T0,
              subject: { id: ALICE_ID, type: 'guest', displayName: 'Alice Chen', email: 'alice@example.com' },
            },
          ],
          nextCursor: null,
        }),
      [`POST /v1/workspace/assets/${FILE_SHAREABLE}/grants`]: (raw) => {
        const body = raw as { email?: string; role?: string };
        granted.push(body);
        if (body.email === 'carol@example.com') {
          return envelope(403, 'permission_denied', { message: 'Cannot share with external member.' });
        }
        return ok(
          {
            id: 'g-new',
            role: body.role ?? 'viewer',
            createdAt: T0,
            subject: { id: BOB_ID, type: 'user', displayName: 'Bob Kim', email: body.email },
          },
          201,
        );
      },
      [`POST /v1/work-items/${ITEM_ID}/resource-links`]: () => {
        const added = linkRow({
          id: 'l-file-1',
          linkId: 'l-file-1',
          source: {
            sourceModule: 'workspace',
            resourceType: 'file',
            resourceId: FILE_SHAREABLE,
            partType: null,
            partId: null,
            revisionId: null,
          },
          title: 'demo-clip.mp4',
          itemVersion: 4,
        });
        rows = [added];
        return ok(added, 201);
      },
    };

    mountResources(null, routes, { item, people });
    expect(await screen.findByText('No linked resources.')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Attach' }));
    await user.click(await screen.findByRole('menuitem', { name: 'From Drive' }));
    expect(await screen.findByRole('radio', { name: /demo-clip\.mp4/ })).toBeTruthy();

    // Item 16: nothing is selected at first and "Attach file" is disabled until a file is chosen.
    const attachButton = screen.getByRole('button', { name: 'Attach file' }) as HTMLButtonElement;
    expect(attachButton.disabled).toBe(true);

    // Selecting a file the user cannot share hides the share checkbox.
    await user.click(screen.getByRole('radio', { name: /shared-readonly\.pdf/ }));
    expect(attachButton.disabled).toBe(false);
    expectAbsent(screen.queryByRole('checkbox', { name: 'Let people on this work open the file' }));
    expectAbsent(
      screen.queryByText(
        /They keep access after they leave the project, until it is removed in Drive\./,
      ),
    );

    // Selecting a shareable file shows the checkbox unchecked by default and names who gets access.
    await user.click(screen.getByRole('radio', { name: /demo-clip\.mp4/ }));
    const checkbox = screen.getByRole('checkbox', { name: 'Let people on this work open the file' });
    expect(checkbox.getAttribute('aria-checked')).toBe('false');
    expect(await screen.findByText(/Alice Chen, Bob Kim and Carol Diaz/)).toBeTruthy();
    expect(
      screen.getAllByText(
        /They keep access after they leave the project, until it is removed in Drive\./,
      ),
    ).toHaveLength(1);

    await user.click(checkbox);
    await user.click(attachButton);

    const fileRow = await screen.findByRole('button', { name: 'Preview demo-clip.mp4' });
    expect(fileRow.textContent).toContain('MP4');
    expect(fileRow.textContent).toContain('4 KB');
    expect(fileRow.textContent).toContain(`Added by ${ME.user.displayName}`);

    // Alice already had editor access so she was skipped; Bob succeeded; Carol failed while file stayed linked.
    expect(granted.map((g) => g.email)).toEqual(['bob@example.com', 'carol@example.com']);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Carol Diaz');
    expect(screen.getByRole('alert').textContent).toContain('File stays linked');

    // Click opens FilePreview dialog with Open in Drive and Download.
    await user.click(fileRow);
    expect(await screen.findByRole('button', { name: 'Open in Drive' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  }, 20000);

  it('keeps the lasting-access notice where files can still be shared when checking who can open the work fails', async () => {
    const user = userEvent.setup();
    const aliceId = '0193b2c4-1111-7111-8111-111111111111';
    const fileId = '0193b2c4-2222-7222-8222-222222222222';
    const item = detailOf(ITEM_ID, 'WRK-11', {
      title: 'Check fails',
      assigneeId: aliceId,
      reporterId: ME.user.id,
      version: 1,
    });
    const shareableAsset = {
      id: fileId,
      kind: 'file',
      title: 'spec.pdf',
      owner: { id: ME.user.id, displayName: ME.user.displayName },
      space: null,
      spaceScope: 'my_drive',
      isStarred: false,
      aiExcluded: false,
      trashedAt: null,
      updatedAt: T0,
      createdAt: T0,
      access: { role: 'owner', canEdit: true, canShare: true, canDelete: true, canTrash: true, canRestore: false },
      fileSummary: { contentType: 'application/pdf', sizeBytes: 1024, currentVersionId: 'v-1', hasThumbnail: false },
      currentVersion: { id: 'v-1', filename: 'spec.pdf', contentType: 'application/pdf', sizeBytes: 1024, versionNumber: 1, hasThumbnail: false },
    };
    const routes: Record<string, Route> = {
      [`GET /v1/work-items/${ITEM_ID}/resource-links`]: () => ok({ data: [], nextCursor: null }),
      [`GET /v1/work-items/${ITEM_ID}/mention-candidates?q=Alice+Chen&limit=100`]: () =>
        envelope(500, 'internal', { message: 'Temporary failure.' }),
      'GET /v1/workspace/spaces?limit=100': () => ok({ data: [], nextCursor: null }),
      'GET /v1/workspace/assets?view=my_drive&limit=10&sort=-updatedAt': () =>
        ok({ data: [shareableAsset], nextCursor: null }),
      'GET /v1/workspace/assets?view=shared_with_me&limit=10&sort=-updatedAt': () =>
        ok({ data: [], nextCursor: null }),
    };

    mountResources(null, routes, {
      item,
      people: [
        { id: aliceId, name: 'Alice Chen', email: 'alice@example.com', orgRole: 'member', jobTitle: 'Eng', teamIds: [] },
      ],
    });
    expect(await screen.findByText('No linked resources.')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Attach' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Upload' }));
    expect(await screen.findByText(/Could not check who can open this work\./)).toBeTruthy();
    expect(
      screen.getAllByText(
        /They keep access after they leave the project, until it is removed in Drive\./,
      ),
    ).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    await user.click(screen.getByRole('button', { name: 'Attach' }));
    await user.click(await screen.findByRole('menuitem', { name: 'From Drive' }));
    await user.click(await screen.findByRole('radio', { name: /spec\.pdf/ }));
    expect(await screen.findByText(/Could not check who can open this work\./)).toBeTruthy();
    // Nobody can be picked here, so there is nobody to warn about.
    expect(screen.getByRole('checkbox', { name: 'Let people on this work open the file' }).hasAttribute('data-disabled')).toBe(true);
    expect(screen.queryAllByText(/They keep access after they leave the project/)).toHaveLength(0);
  }, 20000);

  it('uploads files, retries link without re-uploading when linking fails, and surfaces storage-full errors', async () => {
    const user = userEvent.setup();
    const UPLOADED_ASSET_ID = '0193b2c4-cccc-7ccc-8ccc-ccccccccccc1';
    const BLOB_ID = '0193b2c4-dddd-7ddd-8ddd-ddddddddddd1';
    let initCalls = 0;
    let linkAttempts = 0;
    let rows: Record<string, unknown>[] = [];

    const uploadedAsset = {
      id: UPLOADED_ASSET_ID,
      kind: 'file',
      title: 'spec.txt',
      owner: { id: ME.user.id, displayName: ME.user.displayName },
      space: null,
      spaceScope: 'my_drive',
      isStarred: false,
      aiExcluded: false,
      trashedAt: null,
      purgeAt: null,
      createdAt: T0,
      updatedAt: T0,
      access: { canShare: true, canRename: true, canMove: true, canDuplicate: true, role: 'owner' },
      fileSummary: { contentType: 'text/plain', sizeBytes: 12, currentVersionId: 'v-up', hasThumbnail: false },
      currentVersion: { id: 'v-up', filename: 'spec.txt', contentType: 'text/plain', sizeBytes: 12, versionNumber: 1, hasThumbnail: false },
    };

    const routes: Record<string, Route> = {
      [LIST_PATH]: () => ok({ data: rows, nextCursor: null }),
      'POST /v1/workspace/uploads': (raw) => {
        const body = raw as { filename: string };
        if (body.filename === 'huge.bin') {
          return envelope(507, 'workspace_storage_limit_reached', {
            message: 'Workspace storage limit reached.',
          });
        }
        if (body.filename === 'too-big.mp4') {
          return envelope(413, 'payload_too_large', {
            message: 'File exceeds upload size limit.',
          });
        }
        initCalls += 1;
        return ok(
          {
            blob: { id: BLOB_ID },
            upload: { method: 'PUT', url: 'https://blobs.demo.invalid/put-1', headers: [], expiresAt: '2099-01-01T00:00:00.000Z' },
          },
          201,
        );
      },
      [`POST /v1/blobs/${BLOB_ID}/complete`]: () => ok({ blob: { id: BLOB_ID, status: 'ready' } }),
      'POST /v1/workspace/files': () => ok(uploadedAsset, 201),
      [`GET /v1/workspace/assets/${UPLOADED_ASSET_ID}`]: () => ok(uploadedAsset),
      [`POST /v1/work-items/${ITEM_ID}/resource-links`]: () => {
        linkAttempts += 1;
        if (linkAttempts === 1) {
          return envelope(500, 'internal_error', { message: 'Temporary link failure.' });
        }
        const added = linkRow({
          id: 'l-up-1',
          linkId: 'l-up-1',
          source: {
            sourceModule: 'workspace',
            resourceType: 'file',
            resourceId: UPLOADED_ASSET_ID,
            partType: null,
            partId: null,
            revisionId: null,
          },
          title: 'spec.txt',
          itemVersion: 4,
        });
        rows = [added];
        return ok(added, 201);
      },
    };

    mountResources(null, routes, {
      external: async () => new Response(null, { status: 200 }),
    });

    expect(await screen.findByText('No linked resources.')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Attach' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Upload' }));
    const fileInput = await screen.findByLabelText('Choose files to upload');
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File(['hello world!'], 'spec.txt', { type: 'text/plain' }),
          new File(['big'], 'huge.bin', { type: 'application/octet-stream' }),
          new File(['video'], 'too-big.mp4', { type: 'video/mp4' }),
        ],
      },
    });

    // Storage full and too-large messages are shown clearly.
    expect(await screen.findByText(/Storage is full/i, {}, { timeout: 10000 })).toBeTruthy();
    expect(await screen.findByText(/too large/i, {}, { timeout: 10000 })).toBeTruthy();
    // Link failure offers "Link again" without re-uploading.
    const linkAgain = await screen.findByRole('button', { name: 'Link again spec.txt' }, { timeout: 10000 });
    expect(initCalls).toBe(1);
    await user.click(linkAgain);
    expect(await screen.findByRole('button', { name: 'Preview spec.txt' })).toBeTruthy();
    expect(initCalls).toBe(1);
    expect(linkAttempts).toBe(2);
    // The linked file is one row, not a finished upload as well.
    expect(screen.queryByRole('button', { name: 'Dismiss upload of spec.txt' }) === null).toBe(true);
    expect(screen.getByText('spec.txt uploaded and linked').getAttribute('role')).toBe('status');
  }, 20000);

  it('shows a linked file the viewer cannot open as locked without its name', async () => {
    const LOCKED_FILE_ID = '0193b2c4-eeee-7eee-8eee-eeeeeeeeeee1';
    const routes: Record<string, Route> = {
      [LIST_PATH]: () =>
        ok({
          data: [
            linkRow({
              id: 'l-locked-file',
              linkId: 'l-locked-file',
              source: {
                sourceModule: 'workspace',
                resourceType: 'file',
                resourceId: LOCKED_FILE_ID,
                partType: null,
                partId: null,
                revisionId: null,
              },
              title: 'TopSecretSalaries.pdf',
              hasOpenAccess: false,
            }),
          ],
          nextCursor: null,
        }),
    };
    const { container } = mountResources(null, routes);
    expect(await screen.findByText('Restricted file')).toBeTruthy();
    expect(container.innerHTML).not.toContain('TopSecretSalaries.pdf');
    expect(container.innerHTML).not.toContain(LOCKED_FILE_ID);
  }, 20000);

  it('hides Unlink on archived or read-only items and moves focus to Attach after unlinking the last row', async () => {
    const user = userEvent.setup();
    let rows = [linkRow({})];
    const routes: Record<string, Route> = {
      [LIST_PATH]: () => ok({ data: rows, nextCursor: null }),
      [DELETE_PATH]: () => {
        rows = [];
        return new Response(null, { status: 204 });
      },
    };

    // Archived item: no Unlink button.
    const archivedView = mountResources(null, routes, {
      item: detailOf(ITEM_ID, 'WRK-2', { version: 3, isArchived: true }),
    });
    expect(await screen.findByText('Launch sync')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Unlink Launch sync' }));
    archivedView.unmount();

    // Read-only item (canEdit: false): no Unlink button.
    const readOnlyView = mountResources(null, routes, {
      item: detailOf(ITEM_ID, 'WRK-2', {
        version: 3,
        capabilities: { canEdit: false, canComment: true, canMove: false, canTransition: false, canPromoteChecklist: false },
      }),
    });
    expect(await screen.findByText('Launch sync')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Unlink Launch sync' }));
    readOnlyView.unmount();

    // Editable item: unlinking the last row moves focus to the Attach trigger (never document.body).
    mountResources(null, routes);
    const unlinkBtn = await screen.findByRole('button', { name: 'Unlink Launch sync' });
    await user.click(unlinkBtn);
    await waitFor(() => expectAbsent(screen.queryByText('Launch sync')));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Attach' })));
  }, 20000);

  it('keeps an in-flight upload linking and sharing after panel unmount and preserves per-file share warnings across multi-file uploads', async () => {
    const user = userEvent.setup();
    const ASSET_1 = '0193b2c4-ffff-7fff-8fff-fffffffffff1';
    const ASSET_2 = '0193b2c4-ffff-7fff-8fff-fffffffffff2';
    const BLOB_1 = '0193b2c4-1111-7111-8111-111111111111';
    const BLOB_2 = '0193b2c4-1111-7111-8111-111111111112';
    const CAROL_ID = '0193b2c4-bbbb-7bbb-8bbb-bbbbbbbbbbb3';

    let releaseSecondAttach!: () => void;
    let blobSeq = 0;
    let currentVersion = 3;
    const linkVersions: number[] = [];
    const linkedAssets: string[] = [];

    const makeAsset = (id: string, name: string) => ({
      id,
      kind: 'file',
      title: name,
      owner: { id: ME.user.id, displayName: ME.user.displayName },
      space: null,
      spaceScope: 'my_drive',
      isStarred: false,
      aiExcluded: false,
      trashedAt: null,
      purgeAt: null,
      createdAt: T0,
      updatedAt: T0,
      access: { canShare: true, canRename: true, canMove: true, canDuplicate: true, role: 'owner' },
      fileSummary: { contentType: 'text/plain', sizeBytes: 5, currentVersionId: `v-${id}`, hasThumbnail: false },
      currentVersion: { id: `v-${id}`, filename: name, contentType: 'text/plain', sizeBytes: 5, versionNumber: 1, hasThumbnail: false },
    });
    const asset1 = makeAsset(ASSET_1, 'first.txt');
    const asset2 = makeAsset(ASSET_2, 'second.txt');
    const people: PersonOption[] = [
      { id: ME.user.id, name: ME.user.displayName, email: ME.user.email, orgRole: 'admin', jobTitle: 'Admin', teamIds: [] },
      { id: CAROL_ID, name: 'Carol Diaz', email: 'carol@example.com', orgRole: 'member', jobTitle: 'QA', teamIds: [] },
    ];
    const item = detailOf(ITEM_ID, 'WRK-2', { version: 3, assigneeId: CAROL_ID });

    const routes: Record<string, Route> = {
      ...canOpen('Carol Diaz', CAROL_ID),
      [LIST_PATH]: () => ok({ data: [], nextCursor: null }),
      'POST /v1/workspace/uploads': () => {
        blobSeq += 1;
        const blobId = blobSeq === 1 ? BLOB_1 : BLOB_2;
        return ok(
          {
            blob: { id: blobId },
            upload: { method: 'PUT', url: `https://blobs.demo.invalid/put-${blobSeq}`, headers: [], expiresAt: '2099-01-01T00:00:00.000Z' },
          },
          201,
        );
      },
      [`POST /v1/blobs/${BLOB_1}/complete`]: () => ok({ blob: { id: BLOB_1, status: 'ready' } }),
      [`POST /v1/blobs/${BLOB_2}/complete`]: () => ok({ blob: { id: BLOB_2, status: 'ready' } }),
      'POST /v1/workspace/files': async (raw) => {
        const body = raw as { blobId: string };
        if (body.blobId === BLOB_2) {
          await new Promise<void>((resolve) => {
            releaseSecondAttach = resolve;
          });
          return ok(asset2, 201);
        }
        return ok(asset1, 201);
      },
      [`GET /v1/workspace/assets/${ASSET_1}`]: () => ok(asset1),
      [`GET /v1/workspace/assets/${ASSET_2}`]: () => ok(asset2),
      [`GET /v1/workspace/assets/${ASSET_1}/grants?limit=100`]: () => ok({ data: [], nextCursor: null }),
      [`GET /v1/workspace/assets/${ASSET_2}/grants?limit=100`]: () => ok({ data: [], nextCursor: null }),
      [`POST /v1/workspace/assets/${ASSET_1}/grants`]: () =>
        envelope(403, 'permission_denied', { message: 'Cannot share file 1.' }),
      [`POST /v1/workspace/assets/${ASSET_2}/grants`]: () =>
        ok({ id: 'g-ok', role: 'viewer', createdAt: T0, subject: { id: CAROL_ID, type: 'user', email: 'carol@example.com' } }, 201),
      [`POST /v1/work-items/${ITEM_ID}/resource-links`]: (raw) => {
        const body = raw as { expectedVersion: number; source: { resourceId: string } };
        linkVersions.push(body.expectedVersion);
        linkedAssets.push(body.source.resourceId);
        currentVersion += 1;
        return ok(
          linkRow({
            id: `l-${currentVersion}`,
            linkId: `l-${currentVersion}`,
            source: body.source,
            itemVersion: currentVersion,
          }),
          201,
        );
      },
    };

    const view = mountResources(null, routes, {
      item,
      people,
      external: async () => new Response(null, { status: 200 }),
    });
    expect(await screen.findByText('No linked resources.')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Attach' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Upload' }));
    fireEvent.change(await screen.findByLabelText('Choose files to upload'), {
      target: {
        files: [
          new File(['one'], 'first.txt', { type: 'text/plain' }),
          new File(['two'], 'second.txt', { type: 'text/plain' }),
        ],
      },
    });

    // Wait for first file to link & record its share warning while second file is still in-flight.
    await waitFor(() => expect(linkedAssets).toContain(ASSET_1));
    await waitFor(() => expect(releaseSecondAttach).toBeDefined());

    // Close/unmount panel mid-upload; release second upload -> it still links with incremented version!
    view.unmount();
    releaseSecondAttach();
    await waitFor(() => expect(linkedAssets).toEqual([ASSET_1, ASSET_2]));
    expect(linkVersions).toEqual([3, 4]);

    // Remounting the panel still shows file 1's share warning until explicitly dismissed.
    mountResources(null, routes, { item: detailOf(ITEM_ID, 'WRK-2', { version: 5, assigneeId: CAROL_ID }), people });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Carol Diaz');
    await user.click(screen.getByRole('button', { name: 'Dismiss sharing warning' }));
    expectAbsent(screen.queryByRole('alert'));
  }, 20000);

  it('orders Attachments between Description and Acceptance criteria, splits files from non-files on one query, moves focus from the top button, and handles drop on Attachments only', async () => {
    const user = userEvent.setup();
    const IMG_ID = '0193b2c4-aaaa-7aaa-8aaa-aaaaaaaaaa11';
    const LOCKED_FILE_ID = '0193b2c4-aaaa-7aaa-8aaa-aaaaaaaaaa12';
    const DOC_ID = '0193b2c4-aaaa-7aaa-8aaa-aaaaaaaaaa13';
    const imgAsset = {
      id: IMG_ID,
      kind: 'file',
      title: 'mockup.png',
      owner: { id: ME.user.id, displayName: ME.user.displayName },
      space: null,
      spaceScope: 'my_drive',
      isStarred: false,
      aiExcluded: false,
      trashedAt: null,
      purgeAt: null,
      createdAt: T0,
      updatedAt: T0,
      access: { canShare: true, canRename: true, canMove: true, canDuplicate: true, role: 'owner' },
      fileSummary: { contentType: 'image/png', sizeBytes: 2048, currentVersionId: 'v-img', hasThumbnail: true },
      currentVersion: { id: 'v-img', filename: 'mockup.png', contentType: 'image/png', sizeBytes: 2048, versionNumber: 1, hasThumbnail: true },
    };
    const rows = [
      linkRow({
        id: 'l-img',
        linkId: 'l-img',
        source: { sourceModule: 'workspace', resourceType: 'file', resourceId: IMG_ID, partType: null, partId: null, revisionId: null },
        title: 'mockup.png',
      }),
      linkRow({
        id: 'l-locked-file',
        linkId: 'l-locked-file',
        source: { sourceModule: 'workspace', resourceType: 'file', resourceId: LOCKED_FILE_ID, partType: null, partId: null, revisionId: null },
        title: 'SecretBudget.xlsx',
        hasOpenAccess: false,
      }),
      linkRow({
        id: 'l-doc',
        linkId: 'l-doc',
        source: { sourceModule: 'workspace', resourceType: 'document', resourceId: DOC_ID, partType: null, partId: null, revisionId: null },
        title: 'Product Spec',
      }),
      ORIGIN_CHAT,
      RESTRICTED_ORIGIN,
    ];

    const routes: Record<string, Route> = {
      [LIST_PATH]: () => ok({ data: rows, nextCursor: null }),
      [`GET /v1/workspace/assets/${IMG_ID}`]: () => ok(imgAsset),
      [`GET /v1/workspace/assets/${IMG_ID}/download?variant=thumbnail&disposition=inline`]: () =>
        ok({
          url: 'https://files.test/mockup-thumb.png',
          expiresAt: '2099-01-01T00:00:00.000Z',
          filename: 'mockup.png',
          contentType: 'image/png',
          sizeBytes: 512,
        }),
      [`GET /v1/work-items/${ITEM_ID}/comments?limit=50`]: () => ok({ data: [], nextCursor: null }),
      [`GET /v1/work-items/${ITEM_ID}/history?limit=50`]: () => ok({ data: [], nextCursor: null }),
    };

    const scripted = scriptedRuntime(routes, {
      migrated: ['tasks', 'contacts', 'chat', 'meetings', 'calendar', 'workspace', 'mail'],
    });
    scripted.runtime.setCapabilities(['tasks', 'contacts', 'chat', 'meetings', 'calendar', 'workspace', 'mail']);
    const requests = instrument(scripted.runtime);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const item = detailOf(ITEM_ID, 'WRK-2', { version: 3 });

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider runtime={scripted.runtime}>
          <AccessProvider
            config={API_ONLY}
            capabilities={['tasks', 'contacts', 'chat', 'meetings', 'calendar', 'workspace', 'mail']}
            migrated={['tasks', 'contacts', 'chat', 'meetings', 'calendar', 'workspace', 'mail']}
          >
            <AchillesProvider dataSource={emptyDataSource(ME)}>
              <TooltipProvider>
                <WorkDetailBody
                  detail={item}
                  items={[]}
                  projects={[]}
                  products={[]}
                  teams={[]}
                  people={[]}
                  getRef={() => undefined}
                  onOpen={() => {}}
                  renderDetailResources={(d, p, children) => (
                    <ServerItemResourcesProvider item={d} people={p}>
                      {children}
                    </ServerItemResourcesProvider>
                  )}
                  hasMoreProjects={false}
                  loadingMoreProjects={false}
                  onLoadMoreProjects={() => {}}
                  hasMoreProducts={false}
                  loadingMoreProducts={false}
                  onLoadMoreProducts={() => {}}
                />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>,
    );

    const attachmentsSection = await screen.findByRole('region', { name: 'Attachments' });
    const linkedSection = screen.getByRole('region', { name: 'Linked resources' });
    const descriptionHeading = screen.getByRole('heading', { name: 'Description' });
    const acceptanceHeading = screen.getByRole('heading', { name: 'Acceptance criteria' });
    const customFieldsHeading = screen.getByRole('heading', { name: 'Custom fields' });

    // Order: Description -> Attachments -> Acceptance criteria -> Custom fields -> Linked resources.
    expect(Boolean(descriptionHeading.compareDocumentPosition(attachmentsSection) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(attachmentsSection.compareDocumentPosition(acceptanceHeading) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(acceptanceHeading.compareDocumentPosition(customFieldsHeading) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(customFieldsHeading.compareDocumentPosition(linkedSection) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    // File + restricted file live in Attachments (count = 2); doc + origin + restricted source live in Linked resources.
    expect(await within(attachmentsSection).findByRole('button', { name: 'Preview mockup.png' })).toBeTruthy();
    expect(attachmentsSection.querySelector(`[data-drive-thumbnail="${IMG_ID}"]`)).toBeTruthy();
    expect(within(attachmentsSection).getByText('Restricted file')).toBeTruthy();
    expect(container.innerHTML).not.toContain('SecretBudget.xlsx');
    expect(container.innerHTML).not.toContain(LOCKED_FILE_ID);
    expectAbsent(within(attachmentsSection).queryByText('Product Spec'));
    expectAbsent(within(attachmentsSection).queryByText('Product Team'));

    expect(within(linkedSection).getByText('Product Spec')).toBeTruthy();
    expect(within(linkedSection).getByText('Product Team')).toBeTruthy();
    expect(within(linkedSection).getByText('Restricted source')).toBeTruthy();
    expectAbsent(within(linkedSection).queryByText('mockup.png'));
    expectAbsent(within(linkedSection).queryByText('Restricted file'));

    // Both sections share ONE resource-links query.
    expect(
      requests.filter((r) => r.method === 'GET' && r.path.startsWith(`/v1/work-items/${ITEM_ID}/resource-links`)).length,
    ).toBe(1);

    // Top paperclip shortcut shows count 2 and moves focus to Attachments.
    const shortcut = screen.getByRole('button', { name: /Attachments\s*2/ });
    await user.click(shortcut);
    expect(document.activeElement).toBe(attachmentsSection);

    // Dropping on Linked resources does not open Upload; dropping on Attachments opens Upload with file names.
    const dropped = [
      new File(['a'], 'diagram.png', { type: 'image/png' }),
      new File(['b'], 'notes.txt', { type: 'text/plain' }),
    ];
    fireEvent.drop(linkedSection, { dataTransfer: { types: ['Files'], files: dropped } });
    expectAbsent(screen.queryByRole('dialog'));

    fireEvent.drop(attachmentsSection, { dataTransfer: { types: ['Files'], files: dropped } });
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('diagram.png');
    expect(dialog.textContent).toContain('notes.txt');
    expect(requests.some((r) => r.path === '/v1/workspace/uploads')).toBe(false);
  }, 20000);
});
