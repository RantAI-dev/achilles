// The share dialog on the demo door, one test per behaviour in the brief: where Share is
// offered, who is listed, adding and refusing people, the role ceiling, leaving, links
// shown once, what was removed, the refused dialog, and opening a shared file by notification.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import type {
  AssetPageResponse,
  AssetResponse,
  CreatedShareLinkResponse,
} from '../../../../api/clients/workspace';
import { ApiError } from '../../../../api/errors';
import { useOpenNotification } from '../../../../components/layout/useOpenNotification';
import type { NotificationView } from '../../../../components/notifications/types';
import { describeNotification } from '../../../../lib/notifications/describe';
import {
  ALEX_ID,
  JORDAN_ID,
  MAYA_ID,
  PersonaSwitcher,
  TAYLOR_ID,
  driveRuntime,
  mountDrive,
  resetDemo,
  switchToUser,
  waitForRequest,
  type DemoRewrite,
  type RecordedRequest,
} from './demoDriveHarness';
import {
  LAUNCH_PLAN,
  LAUNCH_PLAN_ID,
  closeDialog,
  grantViaApi,
  linkViaApi,
  mountAs,
  openShareFromRow,
} from './shareHarness';

const HANDBOOK = 'Employee handbook';
const ROADMAP = 'Product Roadmap';
const SCRATCHPAD = 'Personal Q1 Leadership Scratchpad';
const SCRATCHPAD_ID = '15718811-c6cc-56b4-b98e-0a813df1cda0';
const Q4_GROUP_ID = 'd506ec13-0ffa-5617-a4b6-1e8666ec7af6';

afterEach(() => {
  cleanup();
  resetDemo();
});

describe('the share dialog', () => {
  it('1: Share is offered on the row, in More, and on the grid card', async () => {
    mountDrive(driveRuntime([]));

    const dialog = await openShareFromRow(LAUNCH_PLAN);
    expect(await within(dialog).findByText('People with access')).toBeTruthy();
    await closeDialog(dialog);

    // The row's More menu.
    const row = (await screen.findByText(LAUNCH_PLAN)).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'More actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Share' }));
    await closeDialog(await screen.findByRole('dialog'));

    // The grid card.
    await userEvent.click(await screen.findByText('Grid'));
    const cardDialog = await openShareFromRow(LAUNCH_PLAN);
    await closeDialog(cardDialog);
    await userEvent.click(await screen.findByText('List'));
  });

  it('1: Share is offered in the header of an opened file and of an opened Base', async () => {
    mountDrive(driveRuntime([]));
    await userEvent.click(await screen.findByText(LAUNCH_PLAN));
    await userEvent.click(await screen.findByRole('button', { name: 'Share' }));
    await closeDialog(await screen.findByRole('dialog'));
    await userEvent.click(screen.getByRole('button', { name: 'Recent' }));

    await userEvent.click(await screen.findByText(ROADMAP));
    await screen.findByRole('heading', { level: 2, name: ROADMAP });
    await userEvent.click(screen.getByRole('button', { name: 'Share' }));
    await closeDialog(await screen.findByRole('dialog'));
  });

  it('1: a member who may not share sees no Share on the row or the open file', async () => {
    // Jordan may view the handbook through its Space but may not share it.
    mountAs(JORDAN_ID);
    await screen.findByText(HANDBOOK);
    expect(screen.queryAllByRole('button', { name: `Share ${HANDBOOK}` })).toHaveLength(0);
    await userEvent.click(screen.getByText(HANDBOOK));
    await screen.findAllByRole('heading', { level: 1, name: HANDBOOK });
    expect(screen.queryAllByRole('button', { name: 'Share' })).toHaveLength(0);
  });

  it('1: a guest never sees Share', async () => {
    mountAs(TAYLOR_ID);
    await screen.findByText('Northstar Enterprise Pilot Scope & SAML Guide');
    expect(screen.queryAllByRole('button', { name: /^Share / })).toHaveLength(0);
  });

  it('1: a Base made on the server offers Share to its owner', async () => {
    mountDrive(driveRuntime([]));
    await userEvent.click(await screen.findByRole('button', { name: /^New$/ }));
    const items = await screen.findAllByRole('menuitem');
    await userEvent.click(items.find((item) => item.textContent?.trim() === 'Base')!);
    await userEvent.click(await screen.findByRole('button', { name: 'Create Base' }));
    await screen.findByRole('button', { name: 'Star Base' });
    expect(screen.queryAllByRole('button', { name: 'Share' }).length).toBeGreaterThan(0);
  });

  it('2: the owner first, then grants newest first, with Guest and Group marks', async () => {
    await grantViaApi(LAUNCH_PLAN_ID, { email: 'maya@rantai.test', role: 'editor', notify: false });
    await grantViaApi(LAUNCH_PLAN_ID, { email: 'taylor@northstar.test', role: 'viewer', notify: false });
    await grantViaApi(LAUNCH_PLAN_ID, { groupId: Q4_GROUP_ID, role: 'commenter', notify: false });
    // Maya's name comes back missing: her row must still work, named by her email.
    const hideMaya: DemoRewrite = (req, body) => {
      if (req.method !== 'GET' || !req.path.includes('/grants')) return body;
      const page = body as { data: { subject: { id: string } }[] };
      page.data = page.data.map((g) =>
        g.subject.id === MAYA_ID
          ? { ...g, subject: { ...(g.subject as object), displayName: null } }
          : g
      );
      return page;
    };
    mountDrive(driveRuntime([], hideMaya));
    const dialog = await openShareFromRow(LAUNCH_PLAN);

    // The owner leads, with no controls of their own.
    expect(await within(dialog).findByText('Alex Morgan')).toBeTruthy();
    expect(within(dialog).getByText('Owner (You)')).toBeTruthy();
    expect(within(dialog).queryAllByRole('button', { name: 'Remove Alex Morgan' })).toHaveLength(0);

    // Newest first: the group grant, then the guest, then Maya by her email alone.
    const content = dialog.textContent ?? '';
    expect(content.indexOf('Q4 Launch Team')).toBeGreaterThan(-1);
    expect(content.indexOf('Q4 Launch Team')).toBeLessThan(content.indexOf('Taylor Scott'));
    expect(content.indexOf('Taylor Scott')).toBeLessThan(content.indexOf('maya@rantai.test'));
    expect(within(dialog).getByText('Guest')).toBeTruthy();
    expect(within(dialog).getByText('Group')).toBeTruthy();
    expect(within(dialog).getByText('taylor@northstar.test')).toBeTruthy();
    expect(
      within(dialog).getByRole('combobox', { name: 'Role for Taylor Scott' }).textContent
    ).toContain('Viewer');
    expect(within(dialog).getByRole('button', { name: 'Remove Taylor Scott' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Remove maya@rantai.test' })).toBeTruthy();
    expect(
      within(dialog).getByRole('combobox', { name: 'Role for Q4 Launch Team' }).textContent
    ).toContain('Commenter');
  });

  it('3: a refused address stays in the field', async () => {
    mountDrive(driveRuntime([]));
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    expect(await within(dialog).findByText('People need an account here before they can be added.')).toBeTruthy();

    const field = within(dialog).getByLabelText('Add people');
    await userEvent.click(field);
    await userEvent.paste('nobody@example.test');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add person or group' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('No active person or group');
    // What was typed is kept, ready to fix.
    expect((field as HTMLInputElement).value).toBe('nobody@example.test');

  });

  it('3: a suggested person can be added', async () => {
    mountDrive(driveRuntime([]));
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    const field = within(dialog).getByLabelText('Add people');
    await userEvent.click(field);
    await userEvent.paste('David');
    await userEvent.click(await within(dialog).findByRole('option', { name: /David Kim/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add person or group' }));
    expect(await within(dialog).findByRole('button', { name: 'Remove David Kim' })).toBeTruthy();
    expect((field as HTMLInputElement).value).toBe('');
  });

  it('3: a suggested group can be added', async () => {
    mountDrive(driveRuntime([]));
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    const field = within(dialog).getByLabelText('Add people');
    await userEvent.click(field);
    await userEvent.paste('Q4 Launch');
    await userEvent.click(await within(dialog).findByRole('option', { name: /Q4 Launch Team/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add person or group' }));
    expect(await within(dialog).findByRole('button', { name: 'Remove Q4 Launch Team' })).toBeTruthy();
  });

  it('4: roles never exceed the sharer’s own; a grant above the cap shows its role as text', async () => {
    await grantViaApi(LAUNCH_PLAN_ID, { email: 'maya@rantai.test', role: 'editor', notify: false });
    // The sharer is a viewer who may share: nothing above Viewer may be offered.
    const asViewerSharer: DemoRewrite = (req, body) => {
      if (req.method !== 'GET') return body;
      if (req.path === `/v1/workspace/assets/${LAUNCH_PLAN_ID}`) {
        const one = body as AssetResponse;
        return { ...one, access: { ...one.access, role: 'viewer', canShare: true } };
      }
      if (req.path.startsWith('/v1/workspace/assets?')) {
        const page = body as AssetPageResponse;
        return {
          ...page,
          data: page.data.map((a) =>
            a.id === LAUNCH_PLAN_ID
              ? { ...a, access: { ...a.access, role: 'viewer', canShare: true } }
              : a
          ),
        };
      }
      return body;
    };
    mountDrive(driveRuntime([], asViewerSharer));
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    await within(dialog).findByText('Maya Patel');

    // Maya's editor grant is above the cap: her role is text, and removing stays possible
    // (the server refuses a raised role over the ceiling, never the removal itself).
    expect(within(dialog).getByText('Editor')).toBeTruthy();
    expect(
      within(dialog).queryAllByRole('combobox', { name: 'Role for Maya Patel' })
    ).toHaveLength(0);
    expect(within(dialog).getByRole('button', { name: 'Remove Maya Patel' })).toBeTruthy();

    // The add-role choices stop at Viewer, and the untouched default is lowered to it too.
    const addRole = within(dialog).getByRole('combobox', { name: 'Role for new access' });
    expect(addRole.textContent).toContain('Viewer');
    await userEvent.click(addRole);
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent?.trim())).toEqual(['Viewer']);
  });

  it('5: removing your own grant is Leave, and a file you can no longer read says so', async () => {
    await grantViaApi(LAUNCH_PLAN_ID, { email: 'jordan@rantai.test', role: 'commenter', notify: false });
    let lost = false;
    const loseOnLeave: DemoRewrite = (req, body) => {
      if (req.method === 'DELETE' && req.path.includes('/grants/')) lost = true;
      if (lost && req.method === 'GET' && req.path === `/v1/workspace/assets/${LAUNCH_PLAN_ID}`) {
        throw new ApiError({ status: 403, code: 'permission_denied', message: 'No access.' });
      }
      return body;
    };
    mountAs(JORDAN_ID, [], loseOnLeave);
    await userEvent.click(await screen.findByText(LAUNCH_PLAN));
    await userEvent.click(await screen.findByRole('button', { name: 'Share' }));
    const dialog = await screen.findByRole('dialog');

    expect(await within(dialog).findByRole('button', { name: `Leave ${LAUNCH_PLAN}` })).toBeTruthy();
    expect(within(dialog).queryAllByRole('button', { name: 'Remove Jordan Lee' })).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: `Leave ${LAUNCH_PLAN}` }));
    expect(await within(dialog).findByText(/^Leave this file\?/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Yes, leave' }));

    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(await screen.findByText(/^This file is not available\./)).toBeTruthy();
  });

  it('6: links list their audience, expiry, creator and status; role, expiry and revoke work', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    expect(await within(dialog).findByText('No share links yet.')).toBeTruthy();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Create link' }));
    expect(await within(dialog).findByText(/^People in RantAI · No expiry · Created by Alex Morgan, /)).toBeTruthy();
    expect(within(dialog).getByText('Active')).toBeTruthy();

    // Change the role of the live link.
    await userEvent.click(within(dialog).getByRole('combobox', { name: /^Role for link by Alex Morgan, / }));
    await userEvent.click(await screen.findByRole('option', { name: 'Editor' }));
    const patched = await waitForRequest(
      recorded,
      (r) => r.method === 'PATCH' && r.path.includes('/share-links/')
    );
    expect(patched.body).toEqual({ role: 'editor' });

    // Change its expiry to 7 days out.
    await userEvent.click(within(dialog).getByRole('combobox', { name: /^Expiry for link by Alex Morgan, / }));
    await userEvent.click(await screen.findByRole('option', { name: '7 days' }));
    const repatched = await waitForRequest(
      recorded,
      (r) =>
        r.method === 'PATCH' &&
        r.path.includes('/share-links/') &&
        (r.body as { expiresAt?: string }).expiresAt !== undefined
    );
    const expiresAt = (repatched.body as { expiresAt: string }).expiresAt;
    const days = (Date.parse(expiresAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6);
    expect(days).toBeLessThan(8);
    expect(await within(dialog).findByText(/ · Expires \w+ \d+, \d{4} · /)).toBeTruthy();

    // Take the end date off again: null, and the row says No expiry.
    await userEvent.click(within(dialog).getByRole('combobox', { name: /^Expiry for link by Alex Morgan, / }));
    await userEvent.click(await screen.findByRole('option', { name: 'No end date' }));
    const cleared = await waitForRequest(
      recorded,
      (r) =>
        r.method === 'PATCH' &&
        r.path.includes('/share-links/') &&
        'expiresAt' in (r.body as Record<string, unknown>) &&
        (r.body as { expiresAt: unknown }).expiresAt === null
    );
    expect(cleared.body).toEqual({ expiresAt: null });
    expect(await within(dialog).findByText(/ · No expiry · /)).toBeTruthy();

    // Revoke, confirmed; a revoked link offers no controls.
    await userEvent.click(within(dialog).getByRole('button', { name: /^Revoke link by Alex Morgan, / }));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Yes, revoke' }));
    expect(await within(dialog).findByText('Revoked')).toBeTruthy();
    expect(
      within(dialog).queryAllByRole('combobox', { name: /^Role for link by Alex Morgan, / })
    ).toHaveLength(0);
    await waitForRequest(recorded, (r) => r.method === 'DELETE' && r.path.includes('/share-links/'));
  });

  it('6b: an expired link warns that a new expiry or No end date brings it back', async () => {
    const recorded: RecordedRequest[] = [];
    // The list answer shows the one link as expired; the store behind it is untouched.
    const showExpired: DemoRewrite = (req, body) => {
      if (req.method !== 'GET' || !req.path.includes('/share-links')) return body;
      const page = body as { data: { status: string; expiresAt: string | null }[] };
      page.data = page.data.map((l) => ({
        ...l,
        status: 'expired',
        expiresAt: new Date(Date.now() - 86_400_000).toISOString(),
      }));
      return page;
    };
    mountDrive(driveRuntime(recorded, showExpired));
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create link' }));

    expect(
      await within(dialog).findByText(/This link has expired\. Setting a new expiry, or choosing No end date, will make it work again/)
    ).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('combobox', { name: /^Expiry for link by Alex Morgan, / }));
    await userEvent.click(await screen.findByRole('option', { name: 'No end date' }));
    const cleared = await waitForRequest(
      recorded,
      (r) =>
        r.method === 'PATCH' &&
        r.path.includes('/share-links/') &&
        (r.body as { expiresAt?: unknown }).expiresAt === null
    );
    expect(cleared.body).toEqual({ expiresAt: null });
  });

  it('6c: a dialog left open past the end date turns the row expired without a refetch', async () => {
    const HOUR = 3_600_000;
    const realNow = Date.now;
    await linkViaApi(LAUNCH_PLAN_ID, {
      role: 'viewer',
      expiresAt: new Date(realNow() + HOUR).toISOString(),
    });
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    expect(await within(dialog).findByText(/ · Expires \w+ \d+, \d{4} · /)).toBeTruthy();
    expect(within(dialog).queryAllByText(/This link has expired\./)).toHaveLength(0);
    const listFetches = recorded.filter(
      (r) => r.method === 'GET' && r.path.includes('/share-links')
    ).length;

    // Two hours pass (the machine slept through the end date): back on the page, the row
    // itself turns expired and warns, and the links were not fetched again to do it.
    try {
      Date.now = () => realNow() + 2 * HOUR;
      act(() => void window.dispatchEvent(new Event('focus')));
      expect(
        await within(dialog).findByText(/This link has expired\. Setting a new expiry/)
      ).toBeTruthy();
      expect(within(dialog).queryAllByText('Active', { exact: true })).toHaveLength(0);
      expect(within(dialog).queryAllByText('Expired', { exact: true })).toHaveLength(1);
    } finally {
      Date.now = realNow;
    }
    expect(within(dialog).queryAllByRole('combobox', { name: /^Role for link/ })).toHaveLength(0);
    expect(
      recorded.filter((r) => r.method === 'GET' && r.path.includes('/share-links')).length
    ).toBe(listFetches);
  });

  it('6d: a link ending more than 24.8 days out arms a capped timer and arms it again', async () => {
    const MAX_TIMER_MS = 2_147_483_647;
    const realSetTimeout = globalThis.setTimeout;
    const armed: { ms: number; run: () => void }[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
      armed.push({ ms: ms ?? 0, run: fn });
      return realSetTimeout(fn, ms, ...(rest as []));
    }) as typeof setTimeout;
    try {
      await linkViaApi(LAUNCH_PLAN_ID, {
        role: 'viewer',
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      });
      mountDrive(driveRuntime([]));
      const dialog = await openShareFromRow(LAUNCH_PLAN);
      expect(await within(dialog).findByText(/ · Expires \w+ \d+, \d{4} · /)).toBeTruthy();
      // The row timer is capped at the largest setTimeout delay, never beyond it.
      expect(armed.every((t) => t.ms <= MAX_TIMER_MS)).toBe(true);
      const capped = armed.find((t) => t.ms === MAX_TIMER_MS);
      expect(capped).toBeTruthy();
      // When that capped wait ends, the row arms the next wait instead of going quiet.
      const count = armed.length;
      act(() => capped!.run());
      expect(armed.length).toBeGreaterThan(count);
      expect(armed.slice(count).every((t) => t.ms <= MAX_TIMER_MS)).toBe(true);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  it('7: a new link is shown once; copy reports only after it worked, and nothing stays behind', async () => {
    let createdUrl = '';
    const capture: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path.endsWith('/share-links')) {
        createdUrl = (body as CreatedShareLinkResponse).url;
      }
      return body;
    };
    let copied = () => {};
    const clipboard = {
      writeText: (_text: string): Promise<void> => new Promise((resolve) => (copied = resolve)),
    };
    Object.defineProperty(window.navigator, 'clipboard', { value: clipboard, configurable: true });
    try {
      mountDrive(driveRuntime([], capture));
      const dialog = await openShareFromRow(LAUNCH_PLAN);
      await userEvent.click(await within(dialog).findByRole('button', { name: 'Create link' }));

      const field = (await within(dialog).findByLabelText('Your new link')) as HTMLInputElement;
      expect(field.value).toBe(`${window.location.origin}${createdUrl}`);
      expect(await within(dialog).findByText("Copy this link now. It can't be shown again.")).toBeTruthy();

      // Copy reports success only once the clipboard took it.
      await userEvent.click(within(dialog).getByRole('button', { name: 'Copy' }));
      expect(within(dialog).queryAllByText('Link copied.')).toHaveLength(0);
      copied();
      expect(await within(dialog).findByText('Link copied.')).toBeTruthy();

      // On failure the field is selected and the text says to copy by hand.
      clipboard.writeText = async () => {
        throw new Error('denied');
      };
      await userEvent.click(within(dialog).getByRole('button', { name: 'Copy' }));
      expect(await within(dialog).findByText('Copy the link by hand.')).toBeTruthy();
      expect(field.selectionStart).not.toBe(field.selectionEnd);
      expect(field.selectionStart).toBeGreaterThanOrEqual(0);
      expect(within(dialog).queryAllByText('Link copied.')).toHaveLength(0);

      // After closing, the address is gone from the page and from a reopened dialog.
      const token = createdUrl.split('/share/')[1] ?? '';
      await closeDialog(dialog);
      const reopened = await openShareFromRow(LAUNCH_PLAN);
      await within(reopened).findByText('People with access');
      expect(token.length).toBeGreaterThan(0);
      expect(document.body.textContent?.includes(token)).toBe(false);
      expect(screen.queryAllByDisplayValue(new RegExp(token))).toHaveLength(0);
    } finally {
      Object.defineProperty(window.navigator, 'clipboard', {
        value: undefined,
        configurable: true,
      });
    }
  });

  it('7: a new link stays on screen when a later read fails, and no cache keeps its address', async () => {
    let url = '';
    let failing = false;
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method === 'POST' && req.path.endsWith('/share-links')) {
        url = (body as CreatedShareLinkResponse).url;
      }
      if (failing && req.method === 'GET' && req.path.includes('/grants')) {
        throw new ApiError({ status: 500, code: 'internal_error', message: 'Boom.' });
      }
      return body;
    };
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 10 } } });
    mountDrive(driveRuntime([], rewrite), { client });
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Create link' }));
    await within(dialog).findByLabelText('Your new link');

    failing = true;
    act(() => void client.invalidateQueries());
    expect(await within(dialog).findByText('These lists may be out of date or incomplete.')).toBeTruthy();
    expect((within(dialog).getByLabelText('Your new link') as HTMLInputElement).value).toContain(url);

    await closeDialog(dialog);
    const kept = () => {
      const states = [...client.getMutationCache().getAll(), ...client.getQueryCache().getAll()].map((c) => c.state.data);
      return JSON.stringify(states).includes(url.split('/share/')[1]!);
    };
    await waitFor(() => expect(kept()).toBe(false));
  });

  it('8: the old access choices are gone, and the Space line names the Space', async () => {
    mountDrive(driveRuntime([]));

    const mine = await openShareFromRow(SCRATCHPAD);
    expect(await within(mine).findByText('People with access')).toBeTruthy();
    expect(within(mine).queryAllByText(/Everyone who can open/)).toHaveLength(0);
    expect(within(mine).queryAllByRole('button', { name: 'Private' })).toHaveLength(0);
    expect(within(mine).queryAllByText('Disable download, print & copy for guests')).toHaveLength(0);
    expect(within(mine).queryAllByText('Copy Scoped Link')).toHaveLength(0);
    expect(within(mine).queryAllByText('External Link')).toHaveLength(0);
    await closeDialog(mine);

    const inSpace = await openShareFromRow(LAUNCH_PLAN);
    expect(
      await within(inSpace).findByText('Everyone who can open Engineering can open this file.')
    ).toBeTruthy();
  });

  it('9: a refused people list replaces both lists', async () => {
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method !== 'GET' || !req.path.includes('/grants')) return body;
      throw new ApiError({ status: 403, code: 'permission_denied', message: 'No access.' });
    };

    mountDrive(driveRuntime([], rewrite));
    const refusedDialog = await openShareFromRow(LAUNCH_PLAN);
    expect(
      await within(refusedDialog).findByText('You no longer have permission to share this file.')
    ).toBeTruthy();
    expect(within(refusedDialog).queryAllByText('People with access')).toHaveLength(0);
    expect(within(refusedDialog).queryAllByText('Share links')).toHaveLength(0);
    await closeDialog(refusedDialog);
  });

  it('9: another failure of the people list offers Try again', async () => {
    let mode: 'fail' | 'off' = 'fail';
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method !== 'GET' || !req.path.includes('/grants')) return body;
      if (mode === 'fail') {
        throw new ApiError({ status: 500, code: 'internal_error', message: 'Boom.' });
      }
      return body;
    };
    // Retries exhaust at once, so Try again shows inside the test's time budget.
    mountDrive(driveRuntime([], rewrite), {
      client: new QueryClient({ defaultOptions: { queries: { retryDelay: 10 } } }),
    });
    const failedDialog = await openShareFromRow(LAUNCH_PLAN);
    const retry = await within(failedDialog).findByRole('button', { name: 'Try again' });
    mode = 'off';
    await userEvent.click(retry);
    expect(await within(failedDialog).findByText('People with access')).toBeTruthy();
  });

  it('10: a share notification opens the file in Workspace, and a restricted one opens nothing', async () => {
    const share: NotificationView = {
      id: 'n-share',
      recipientId: JORDAN_ID,
      kind: 'workspace_share',
      source: 'workspace',
      actorId: ALEX_ID,
      target: { type: 'asset', id: LAUNCH_PLAN_ID, parentId: null },
      preview: LAUNCH_PLAN,
      count: 1,
      isRead: false,
      readAt: null,
      isSilent: false,
      isRestricted: false,
      occurredAt: '2026-12-04T08:30:00.000Z',
      createdAt: '2026-12-04T08:30:00.000Z',
    };
    let openShare: ReturnType<typeof useOpenNotification> | null = null;
    const Probe = () => {
      openShare = useOpenNotification();
      return <p>{describeNotification(share, { name: 'Alex Morgan', avatarUrl: null }).title}</p>;
    };
    mountDrive(driveRuntime([]), { extra: <><PersonaSwitcher /><Probe /></> });
    act(() => switchToUser!(JORDAN_ID));
    await screen.findByText(LAUNCH_PLAN);
    expect(await screen.findByText('Alex Morgan shared a file with you')).toBeTruthy();

    let openedRestricted = true;
    act(() => {
      openedRestricted = openShare!({ ...share, isRestricted: true });
    });
    expect(openedRestricted).toBe(false);
    expect(screen.queryAllByRole('heading', { level: 1, name: LAUNCH_PLAN })).toHaveLength(0);

    let opened = false;
    act(() => {
      opened = openShare!(share);
    });
    expect(opened).toBe(true);
    await screen.findAllByRole('heading', { level: 1, name: LAUNCH_PLAN });
  });
});
