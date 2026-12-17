// The opened file and the server agree: what the header or the list changes is saved there first, and
// a refused file is closed at once. The retry cases use the app's own client, which retries by default.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetResponse } from '../../../../api/clients/workspace';
import { ApiError } from '../../../../api/errors';
import { useAchilles } from '../../../../store/AchillesContext';
import { driveRuntime, mountDrive, resetDemo, type DemoRewrite, type RecordedRequest } from './demoDriveHarness';

const LAUNCH_PLAN_ID = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const ROADMAP_ID = 'b62e0f49-9497-5dc1-b67e-ab41b5e8633d';
const HANDBOOK_ID = '7a1e0000-0000-4000-8000-000000000003';
const LAUNCH_PLAN_PATH = `/v1/workspace/assets/${LAUNCH_PLAN_ID}`;

afterEach(() => {
  cleanup();
  resetDemo();
});

async function openLaunchPlan(): Promise<void> {
  await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
  await screen.findByRole('button', { name: 'AI Writing Assist' });
}

describe('the opened file follows the server', () => {
  it('a move from the header shows the new Space in the header', async () => {
    mountDrive(driveRuntime([]));
    await openLaunchPlan();
    expect(screen.getByText(/^Engineering · Updated/)).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Move to Space' }));
    const dialog = await screen.findByRole('dialog', { name: 'Move to Space' });
    await userEvent.click(await within(dialog).findByRole('button', { name: /^Finance & Ops/ }));
    expect(await screen.findByText(/^Finance & Ops · Updated/)).toBeTruthy();
  });

  it('a star set in the list is set in the header of the opened file', async () => {
    mountDrive(driveRuntime([]));
    const title = await screen.findByText('Q4 Product Launch Plan');
    await userEvent.click(within(title.closest('tr')!).getByRole('button', { name: 'Unstar file' }));
    await openLaunchPlan();
    expect(await screen.findByRole('button', { name: 'Star file' })).toBeTruthy();
  });

  it('a refused star says so, and the header keeps the star it had', async () => {
    const refuse: DemoRewrite = (req, body) => {
      if (!req.path.endsWith('/star')) return body;
      throw new ApiError({ status: 409, code: 'asset_trashed', message: 'This file is in Trash.' });
    };
    mountDrive(driveRuntime([], refuse));
    await openLaunchPlan();
    await userEvent.click(screen.getByRole('button', { name: 'Unstar file' }));
    expect(await screen.findByText('This file is in Trash.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unstar file' })).toBeTruthy();
  });

  it('a second click while a star change runs sends nothing', async () => {
    const recorded: RecordedRequest[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held: DemoRewrite = async (req, body) => {
      if (req.path.endsWith('/star')) await gate;
      return body;
    };
    mountDrive(driveRuntime(recorded, held));
    await openLaunchPlan();
    const star = screen.getByRole('button', { name: 'Unstar file' });
    await userEvent.click(star);
    await userEvent.click(star);
    release();
    expect(await screen.findByRole('button', { name: 'Star file' })).toBeTruthy();
    expect(recorded.filter((r) => r.path.endsWith('/star')).map((r) => r.method)).toEqual(['DELETE']);
  });

  it('a star set in the header is set in the list, and can be changed back', async () => {
    mountDrive(driveRuntime([]));
    await openLaunchPlan();
    await userEvent.click(screen.getByRole('button', { name: 'Unstar file' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Star file' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Unstar file' }));
    await screen.findByRole('button', { name: 'Star file' });

    await userEvent.click(screen.getByRole('button', { name: 'Recent' }));
    const row = (await screen.findByText('Q4 Product Launch Plan')).closest('tr')!;
    expect(await within(row).findByRole('button', { name: 'Star file' })).toBeTruthy();
  });

  it('a refused read while the file is open closes it', async () => {
    let lost = false;
    const refuseLater: DemoRewrite = (req, body) => {
      if (!lost || req.method !== 'GET' || req.path !== LAUNCH_PLAN_PATH) return body;
      throw new ApiError({ status: 403, code: 'permission_denied', message: 'No access.' });
    };
    mountDrive(driveRuntime([], refuseLater));
    await openLaunchPlan();
    lost = true;
    await userEvent.click(screen.getByRole('button', { name: 'Unstar file' }));
    expect(await screen.findByText(/^This file is not available\./)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Star file' })).toHaveLength(0);
  });

  it('a project linked from the open file shows in its header', async () => {
    mountDrive(driveRuntime([]));
    await openLaunchPlan();
    expect(screen.queryAllByText('WEB')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Link to Project' }));
    const dialog = await screen.findByRole('dialog', { name: 'Link to Project' });
    await userEvent.click(within(dialog).getByRole('button', { name: /^WEB/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(screen.queryAllByText('WEB')).toHaveLength(1);
  });

  it('the panel beside an open Base shows the title the server has', async () => {
    const renamed: DemoRewrite = (req, body) =>
      req.method === 'GET' && req.path === `/v1/workspace/assets/${ROADMAP_ID}`
        ? { ...(body as AssetResponse), title: 'Roadmap 2027' }
        : body;
    mountDrive(driveRuntime([], renamed));
    await userEvent.click(await screen.findByText('Product Roadmap'));
    expect(await screen.findByRole('heading', { level: 2, name: 'Roadmap 2027' })).toBeTruthy();
    expect(screen.queryAllByText('Product Roadmap')).toHaveLength(0);
  });

  it('a comment typed on one file is not on the next one, already read', async () => {
    let open: (id: string) => void = () => {};
    const Probe = () => {
      open = useAchilles().setActiveAssetId;
      return null;
    };
    mountDrive(driveRuntime([]), { extra: <Probe /> });
    // The next file is read before, so no loader comes between the two and unmounts the editor.
    await screen.findByText('Q4 Product Launch Plan');
    act(() => open(HANDBOOK_ID));
    await screen.findAllByRole('heading', { level: 1, name: 'Employee handbook' });
    act(() => open(LAUNCH_PLAN_ID));
    await screen.findAllByRole('heading', { level: 1, name: 'Q4 Product Launch Plan' });
    await userEvent.click(screen.getByPlaceholderText('Add anchored comment...'));
    await userEvent.paste('Only on the launch plan');
    await userEvent.click(screen.getByRole('button', { name: 'Post comment' }));
    expect(screen.getByText('Only on the launch plan')).toBeTruthy();

    act(() => open(HANDBOOK_ID));
    await screen.findAllByRole('heading', { level: 1, name: 'Employee handbook' });
    expect(document.body.textContent?.includes('Only on the launch plan')).toBe(false);
  });
});

describe('a file the server refuses, with the app\'s retrying client', () => {
  const refusals = [
    { status: 403, code: 'permission_denied', text: /^This file is not available\./ },
    { status: 404, code: 'not_found', text: /^This file is not available\./ },
    { status: 401, code: 'unauthorized', text: /^Session ended\.$/ },
  ];
  for (const { status, code, text } of refusals) {
    it(`${status} is shown at once and asked for once`, async () => {
      const recorded: RecordedRequest[] = [];
      const refuse: DemoRewrite = (req, body) => {
        if (req.method !== 'GET' || req.path !== LAUNCH_PLAN_PATH) return body;
        throw new ApiError({ status, code, message: 'Session ended.' });
      };
      mountDrive(driveRuntime(recorded, refuse), { client: new QueryClient() });
      await userEvent.click(await screen.findByText('Q4 Product Launch Plan'));
      await waitFor(() => expect(screen.getByText(text)).toBeTruthy());
      expect(recorded.filter((r) => r.path === LAUNCH_PLAN_PATH)).toHaveLength(1);
    });
  }

  it('a refused list is asked for once too', async () => {
    const recorded: RecordedRequest[] = [];
    const isMyDrive = (path: string) => path.includes('view=my_drive') && path.includes('limit=50');
    const refuse: DemoRewrite = (req, body) => {
      if (!isMyDrive(req.path)) return body;
      throw new ApiError({ status: 403, code: 'permission_denied', message: 'No access.' });
    };
    mountDrive(driveRuntime(recorded, refuse), { client: new QueryClient() });
    await userEvent.click(await screen.findByRole('button', { name: 'My Drive' }));
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(recorded.filter((r) => isMyDrive(r.path))).toHaveLength(1);
  });
});
