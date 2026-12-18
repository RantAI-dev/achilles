// The opened file on the demo door. The server's record decides what the open view shows: the rights
// come from its `access`, the prototype content from the demo's workspace-content fixture.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ApiError } from '../../../../api/errors';
import { createFetchTransport, type Transport, type TransportRequest } from '../../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import { AchillesShell } from '../../../../components/layout/AchillesShell';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../store/AchillesContext';
import type { WorkspaceAsset } from '../../../../types/achilles';
import { FormView } from '../../views/FormView';

const PRODUCT_LAUNCH_PLAN = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const CUSTOMER_FEEDBACK_SURVEY = '304a6457-9782-59e2-8e4d-d324f4109199';
const PRODUCT_ROADMAP = 'b62e0f49-9497-5dc1-b67e-ab41b5e8633d';
const NOT_AVAILABLE = 'This file is not available. It may have been moved, or your access changed.';
const EMPLOYEE_HANDBOOK = '7a1e0000-0000-4000-8000-000000000003';

// Starring writes the demo store, which outlives one test, so each test starts from the fixtures.
afterEach(() => {
  demoRuntime!.fetch.reset();
});

/** The demo door, except that one asset's record is answered as `rewrite` says (another role, say). */
function servedWith(assetId: string, rewrite: (record: AssetResponse) => AssetResponse, onRequest?: (path: string) => void): RuntimeHandle {
  const demo = demoRuntime!;
  const demoTransport = createFetchTransport({ fetch: demo.fetch, baseUrl: '' });
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      onRequest?.(req.path);
      const body = await demoTransport.request<T>(req);
      if (req.method === 'GET' && req.path === `/v1/workspace/assets/${assetId}`) {
        return rewrite(body as unknown as AssetResponse) as unknown as T;
      }
      return body;
    },
  };
  return {
    router: { auth: transport, forFeature: () => transport, external: () => demo.fetch },
    setActingUser: () => {},
    resetDemo: () => {},
  };
}

function mountDrive(runtime?: RuntimeHandle, client?: QueryClient) {
  window.history.replaceState(null, '', '/workspace');
  const shell = (
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <TooltipProvider>
        <AchillesShell />
      </TooltipProvider>
    </AchillesProvider>
  );
  const routed = runtime ? <RuntimeProvider runtime={runtime}>{shell}</RuntimeProvider> : shell;
  return render(client ? <QueryClientProvider client={client}>{routed}</QueryClientProvider> : routed);
}

function headingTexts(): (string | null)[] {
  return screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent);
}

describe('opened file on the demo door', () => {
  it('opens a doc from its row and shows its title and editor', async () => {
    mountDrive();
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    expect(headingTexts()).toContain('Q4 Product Launch Plan');
    expect(screen.queryAllByText('Read-only', { exact: true })).toHaveLength(0);
  });

  it('a viewer role hides the edit controls', async () => {
    mountDrive(
      servedWith(PRODUCT_LAUNCH_PLAN, (record) => ({
        ...record,
        access: { ...record.access, role: 'viewer', canRename: false, canMove: false, canShare: false },
      }))
    );
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByText('Read-only preview')).toBeTruthy();
    expect(screen.getByText('Read-only', { exact: true })).toBeTruthy();
    expect(screen.queryAllByText('Document editor')).toHaveLength(0);
    expect(screen.queryAllByText(/editors online|Live Sync/)).toHaveLength(0);
  });

  it('a file the server does not show opens the not-available state, and Back to Drive returns to the list', async () => {
    // Recent lists only files the viewer can open, so the missing record is served for this one.
    mountDrive(
      servedWith(EMPLOYEE_HANDBOOK, () => {
        throw new ApiError({ status: 404, code: 'not_found', message: 'Not found' });
      })
    );
    await userEvent.click(await screen.findByText('Employee handbook'));
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Back to Drive' }));
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('row').length).toBeGreaterThan(1);
    expect(headingTexts()).toEqual(['Recent']);
  });

  it('a file the New menu creates opens in its editor', async () => {
    mountDrive();
    await userEvent.click(await screen.findByRole('button', { name: /^New$/ }));
    const items = await screen.findAllByRole('menuitem');
    await userEvent.click(items.find((item) => item.textContent?.trim() === 'Document')!);
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    expect(headingTexts()).toContain('Untitled Document');
  });

  it('a file kind opens the file view, and not that access was lost', async () => {
    mountDrive(servedWith(EMPLOYEE_HANDBOOK, (record) => ({ ...record, kind: 'file' })));
    await userEvent.click(await screen.findByText('Employee handbook'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Employee handbook' })).toBeTruthy();
    expect(screen.queryByText(NOT_AVAILABLE)).toBeNull();
    expect(screen.queryByText('This type of file cannot be opened here yet.')).toBeNull();
  });

  it('a Base from a template is created on the server, opens, and is starred there', async () => {
    const asked: string[] = [];
    mountDrive(servedWith('', (record) => record, (path) => asked.push(path)), new QueryClient());
    await userEvent.click(await screen.findByRole('button', { name: /^New$/ }));
    const items = await screen.findAllByRole('menuitem');
    await userEvent.click(items.find((item) => item.textContent?.trim() === 'Base')!);
    await userEvent.click(await screen.findByRole('button', { name: 'Create Base' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Star Base' }));
    expect(await screen.findByRole('button', { name: 'Unstar Base' })).toBeTruthy();
    expect(asked).toContain('/v1/workspace/assets');
    expect(asked.some((path) => path.endsWith('/star'))).toBe(true);
  });

  it('closes the file when a later read is refused, although the first one is cached', async () => {
    let refuse = false;
    const client = new QueryClient();
    const runtime = servedWith(PRODUCT_LAUNCH_PLAN, (record) => {
      if (refuse) throw new ApiError({ status: 404, code: 'not_found', message: 'Not found' });
      return record;
    });
    mountDrive(runtime, client);
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByRole('button', { name: 'AI Writing Assist' })).toBeTruthy();
    refuse = true;
    await act(() => client.invalidateQueries({ queryKey: ['workspace'] }));
    expect(await screen.findByText(NOT_AVAILABLE)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'AI Writing Assist' })).toHaveLength(0);
  });

  it('names the Space and offers Move as the server says, not as the context says', async () => {
    mountDrive(
      servedWith(PRODUCT_LAUNCH_PLAN, (record) => ({
        ...record,
        space: { id: '7a1e0000-0000-4000-8000-0000000000ff', name: 'Only On The Server' },
        access: { ...record.access, canMove: false },
      }))
    );
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    expect(await screen.findByText(/^Only On The Server · Updated/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Move to Space' })).toBeNull();
  });

  it('starring from the opened header goes to the server, and the header shows the server record', async () => {
    mountDrive();
    await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
    await userEvent.click(await screen.findByRole('button', { name: 'Unstar file' }));
    expect(await screen.findByRole('button', { name: 'Star file' })).toBeTruthy();
  });
});

function formAsset(backingBaseId: string | undefined): WorkspaceAsset {
  return {
    id: CUSTOMER_FEEDBACK_SURVEY,
    title: 'Customer Feedback Survey',
    type: 'form',
    folder: 'Operations',
    driveSection: 'shared-drives',
    ownerId: 'cfee272a-fb45-51e4-ae97-94771712ebae',
    updatedAt: '3h ago',
    starred: false,
    linkAccess: 'guest',
    disableDownload: false,
    guests: [],
    description: '',
    backingBaseId,
  };
}

describe('form backing Base', () => {
  it('shows the Base the form is linked to', async () => {
    render(
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>
          <FormView asset={formAsset(PRODUCT_ROADMAP)} canEdit />
        </TooltipProvider>
      </AchillesProvider>
    );
    expect(await screen.findByRole('button', { name: 'Product Roadmap (Base)' })).toBeTruthy();
  });

  it('with no link, shows no Base and does not pick the first Base the viewer can see', async () => {
    render(
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>
          <FormView asset={formAsset(undefined)} canEdit />
        </TooltipProvider>
      </AchillesProvider>
    );
    expect(await screen.findByPlaceholderText('Edit permission on linked Base required to submit responses')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /\(Base\)$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open in Base →' })).toBeNull();
  });
});
