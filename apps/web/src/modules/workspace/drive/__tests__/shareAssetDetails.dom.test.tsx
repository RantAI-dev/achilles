// The share dialog beyond its main path: the suggestion list by keyboard, long lists, another person
// taking over the session, a file in the trash, and what each row does with its own refusal.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import type { AssetResponse, ShareLinkPageResponse } from '../../../../api/clients/workspace';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ApiError } from '../../../../api/errors';
import {
  ALEX_ID,
  demoDriveStore,
  JORDAN_ID,
  MAYA_ID,
  TAYLOR_ID,
  navigateToEntity,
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
  revokedLinksViaApi,
} from './shareHarness';

const ROADMAP = 'Product Roadmap';
const LAUNCH_PLAN_PATH = `/v1/workspace/assets/${LAUNCH_PLAN_ID}`;
const LINK = { role: 'viewer', audience: 'members', expiresAt: null };

/**
 * A Doc carrying a chat's grant, as a row written before creating a document from a chat
 * closed: the chat is made on the demo door, the document and its grant behind the API.
 */
async function docFromChat(chat: Record<string, unknown>, title: string): Promise<void> {
  demoRuntime!.fetch.setActingUser(ALEX_ID);
  const post = async (path: string, body: unknown) => {
    const res = await demoRuntime!.fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    // 200 for a direct message that already exists.
    expect(res.status).toBeLessThan(300);
    return res.json();
  };
  const { id: conversationId } = (await post('/v1/conversations', chat)) as { id: string };
  const headers = { 'content-type': 'application/json' };
  const created = await demoRuntime!.fetch('/v1/workspace/assets', {
    method: 'POST',
    headers,
    body: JSON.stringify({ kind: 'base', title }),
  });
  const { id: assetId } = (await created.json()) as { id: string };
  const record = demoDriveStore.workspace.assets.get(assetId)!;
  record.kind = 'doc';
  demoDriveStore.workspace.grants.push({
    id: crypto.randomUUID(),
    orgId: record.orgId,
    assetId,
    subjectType: 'conversation',
    subjectId: conversationId,
    role: 'editor',
    grantedBy: ALEX_ID,
    createdAt: new Date().toISOString(),
    seq: demoDriveStore.nextSeq(),
  });
}

const refuse = () => {
  throw new ApiError({ status: 409, code: 'conflict', message: 'Refused for this test.' });
};

afterEach(() => {
  cleanup();
  resetDemo();
});

async function typePerson(dialog: HTMLElement, text: string): Promise<HTMLInputElement> {
  const field = (await within(dialog).findByLabelText('Add people')) as HTMLInputElement;
  await userEvent.click(field);
  await userEvent.paste(text);
  return field;
}

describe('the share dialog in detail', () => {
  it('a chat row says who the chat lets in, and names the chat only when it has a name', async () => {
    await docFromChat({ kind: 'channel', name: 'Tim peluncuran', memberIds: [MAYA_ID] }, 'Rencana peluncuran');
    await docFromChat({ kind: 'dm', userId: JORDAN_ID }, 'Catatan mingguan');
    mountAs(ALEX_ID);
    const note = 'Includes people who join later. Guests and other organizations are not included.';

    const named = await openShareFromRow('Rencana peluncuran');
    expect(await within(named).findByText('Everyone in Tim peluncuran')).toBeTruthy();
    expect(within(named).getByText('Chat')).toBeTruthy();
    // The note wraps: a cut line would hide who is left out.
    expect(within(named).getByText(note).className).not.toContain('truncate');
    expect(within(named).getByRole('button', { name: 'Remove Everyone in Tim peluncuran' })).toBeTruthy();
    await closeDialog(named);

    const unnamed = await openShareFromRow('Catatan mingguan');
    expect(await within(unnamed).findByText('Everyone in a chat')).toBeTruthy();
    await userEvent.click(within(unnamed).getByRole('button', { name: 'Remove Everyone in a chat' }));
    await waitFor(() => expect(within(unnamed).queryAllByText(note)).toHaveLength(0));
  });

  it('arrows and Enter pick a suggestion; Escape closes the list and not the dialog', async () => {
    mountAs(ALEX_ID);
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    const field = await typePerson(dialog, 'David');
    expect(await within(dialog).findByRole('option', { name: /David Kim/ })).toBeTruthy();

    await userEvent.keyboard('{Escape}');
    expect(within(dialog).queryAllByRole('option')).toHaveLength(0);
    expect(screen.queryAllByRole('dialog')).toHaveLength(1);

    await userEvent.keyboard('{ArrowDown}');
    const option = within(dialog).getByRole('option', { name: /David Kim/ });
    expect(option.getAttribute('aria-selected')).toBe('true');
    expect(field.getAttribute('aria-activedescendant')).toBe(option.id);
    await userEvent.keyboard('{Enter}');
    expect(field.value).toBe('David Kim');
    expect(within(dialog).queryAllByRole('option')).toHaveLength(0);
    await userEvent.keyboard('{Enter}');
    expect(await within(dialog).findByRole('button', { name: 'Remove David Kim' })).toBeTruthy();
  });

  it('arrows go round the list both ways, and Tab closes it', async () => {
    mountAs(ALEX_ID);
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    const field = await typePerson(dialog, '@rantai.test');
    const options = await within(dialog).findAllByRole('option');
    expect(options.length).toBeGreaterThan(1);
    const chosen = () => options.findIndex((o) => o.id === field.getAttribute('aria-activedescendant'));
    await userEvent.keyboard('{ArrowUp}');
    expect(chosen()).toBe(options.length - 1);
    await userEvent.keyboard('{ArrowDown}');
    expect(chosen()).toBe(0);
    await userEvent.keyboard('{ArrowUp}');
    expect(chosen()).toBe(options.length - 1);
    await userEvent.tab();
    expect(within(dialog).queryAllByRole('option')).toHaveLength(0);
    expect(field.hasAttribute('aria-controls')).toBe(false);
  });

  it('Escape closes the dialog when no suggestion is shown', async () => {
    mountAs(ALEX_ID);
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    await typePerson(dialog, 'nobody by this name');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
  });

  it('Enter that ends an input method composition adds nobody', async () => {
    const recorded: RecordedRequest[] = [];
    mountAs(ALEX_ID, recorded);
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    const field = await typePerson(dialog, 'david@rantai.test');
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 });
    await within(dialog).findByText('People with access');
    expect(recorded.filter((r) => r.method === 'POST')).toEqual([]);
    expect(field.value).toBe('david@rantai.test');
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 13 });
    await waitForRequest(recorded, (r) => r.method === 'POST' && r.path.endsWith('/grants'));
  });

  it('does not suggest the sharer, the owner, or anyone who already has access', async () => {
    await grantViaApi(LAUNCH_PLAN_ID, { email: 'maya@rantai.test', role: 'viewer', notify: false });
    mountAs(JORDAN_ID);
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    await within(dialog).findByText('Maya Patel');
    await typePerson(dialog, '@rantai.test');
    const names = (await within(dialog).findAllByRole('option')).map((o) => o.textContent);
    expect(names.some((name) => name?.includes('David Kim'))).toBe(true);
    expect(names.filter((name) => /Jordan Lee|Alex Morgan|Maya Patel/.test(name ?? ''))).toEqual([]);
  });

  it('Try again reads the later page that failed, also when answers take time', async () => {
    await revokedLinksViaApi(LAUNCH_PLAN_ID, 51, LINK);
    let failing = true;
    const rewrite: DemoRewrite = async (req, body) => {
      if (!req.path.includes('/share-links')) return body;
      await new Promise((resolve) => setTimeout(resolve, 40));
      if (!failing || !req.path.includes('cursor=')) return body;
      throw new ApiError({ status: 500, code: 'internal_error', message: 'Boom.' });
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mountAs(ALEX_ID, [], rewrite, client);
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    await within(dialog).findByText('These lists may be out of date or incomplete.');
    const shown = within(dialog).getAllByText('Revoked').length;
    expect(shown).toBe(50);
    // A link made meanwhile is on the first page, so the list is complete only if that page is read again too.
    await revokedLinksViaApi(LAUNCH_PLAN_ID, 1, LINK);
    failing = false;
    fireEvent.click(within(dialog).getByText('Try again'));
    await waitFor(() => expect(within(dialog).getAllByText('Revoked').length).toBe(52));
    expect(within(dialog).queryAllByText('Try again')).toHaveLength(0);
  });

  it('says that more is coming while a later page is on its way', async () => {
    await revokedLinksViaApi(LAUNCH_PLAN_ID, 51, LINK);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    mountAs(ALEX_ID, [], async (req, body) => {
      if (req.path.includes('cursor=')) await held;
      return body;
    });
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    expect(await within(dialog).findByText('Loading more…')).toBeTruthy();
    expect(within(dialog).getAllByText('Revoked')).toHaveLength(50);
    release();
    await waitFor(() => expect(within(dialog).getAllByText('Revoked')).toHaveLength(51));
    expect(within(dialog).queryAllByText('Loading more…')).toHaveLength(0);
  });

  it('a write refused because the right to share went takes the controls away', async () => {
    await grantViaApi(LAUNCH_PLAN_ID, { email: 'maya@rantai.test', role: 'viewer', notify: false });
    let lost = false;
    mountAs(ALEX_ID, [], (req, body) => {
      if (lost && /\/(grants|share-links)/.test(req.path)) {
        throw new ApiError({ status: 403, code: 'forbidden', message: 'Refused for this test.' });
      }
      return body;
    });
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    const remove = await within(dialog).findByRole('button', { name: 'Remove Maya Patel' });
    lost = true;
    await userEvent.click(remove);
    expect(await within(dialog).findByText('You no longer have permission to share this file.')).toBeTruthy();
    expect(within(dialog).queryAllByRole('button', { name: /^Remove |Create link/ })).toHaveLength(0);
  });

  it('closes when another person takes over the session, and nothing is asked as them', async () => {
    const recorded: RecordedRequest[] = [];
    mountAs(ALEX_ID, recorded);
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    await within(dialog).findByText('People with access');
    recorded.length = 0;
    act(() => switchToUser!(TAYLOR_ID));
    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
    await screen.findByText('Northstar Enterprise Pilot Scope & SAML Guide');
    expect(recorded.filter((r) => /\/(grants|share-links)/.test(r.path))).toEqual([]);
  });

  it('a file in the trash offers no Share in its header and no controls in the dialog', async () => {
    await revokedLinksViaApi(LAUNCH_PLAN_ID, 51, LINK);
    const trashed: DemoRewrite = async (req, body) => {
      if (req.method !== 'GET' || req.path !== LAUNCH_PLAN_PATH) return body;
      // Later than the first page of links, which must not ask for a second one meanwhile.
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { ...(body as AssetResponse), trashedAt: '2026-12-01T08:00:00.000Z' };
    };
    const recorded: RecordedRequest[] = [];
    const mounted = mountAs(ALEX_ID, recorded, trashed);
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    expect(
      await within(dialog).findByText('This file is in the trash, so its sharing cannot be changed.')
    ).toBeTruthy();
    expect(within(dialog).queryAllByLabelText('Add people')).toHaveLength(0);
    expect(within(dialog).queryAllByRole('button', { name: 'Create link' })).toHaveLength(0);
    expect(recorded.filter((r) => r.path.includes('cursor='))).toEqual([]);
    mounted.unmount();

    mountAs(ALEX_ID, [], trashed);
    await userEvent.click(await screen.findByText(LAUNCH_PLAN));
    // A trashed file opens its trashed state, never the editor and its header.
    expect(await screen.findByText(/is in Trash\./)).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Share' })).toHaveLength(0);
  });

  it('a role change and a removal reach the server; a refusal shows under its own row only', async () => {
    await grantViaApi(LAUNCH_PLAN_ID, { email: 'maya@rantai.test', role: 'viewer', notify: false });
    await grantViaApi(LAUNCH_PLAN_ID, { email: 'david@rantai.test', role: 'viewer', notify: false });
    const recorded: RecordedRequest[] = [];
    let refusing = false;
    mountAs(ALEX_ID, recorded, (req, body) => (refusing && req.method === 'DELETE' ? refuse() : body));
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    await userEvent.click(await within(dialog).findByRole('combobox', { name: 'Role for Maya Patel' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Editor' }));
    const patched = await waitForRequest(recorded, (r) => r.method === 'PATCH');
    expect(patched.body).toEqual({ role: 'editor' });

    refusing = true;
    const remove = within(dialog).getByRole('button', { name: 'Remove David Kim' });
    await userEvent.click(remove);
    const alert = await within(dialog).findByRole('alert');
    const grants = within(dialog).getAllByRole('button', { name: /^Remove / });
    const others = grants.filter((button) => button !== remove);
    // The smallest element around both the button and the message holds no other person.
    let row: HTMLElement = remove;
    while (!row.contains(alert)) row = row.parentElement!;
    expect(others.length).toBeGreaterThan(0);
    expect(others.some((button) => row.contains(button))).toBe(false);
    expect(within(dialog).getAllByRole('alert')).toHaveLength(1);
    expect(within(dialog).getByRole('button', { name: 'Remove Maya Patel' })).toBeTruthy();
  });

  it('Notify is sent as it is set', async () => {
    const recorded: RecordedRequest[] = [];
    mountAs(ALEX_ID, recorded);
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    await typePerson(dialog, 'david@rantai.test');
    await userEvent.click(within(dialog).getByRole('switch', { name: 'Notify' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add person or group' }));
    const posted = await waitForRequest(recorded, (r) => r.method === 'POST' && r.path.endsWith('/grants'));
    expect(posted.body).toEqual({ email: 'david@rantai.test', role: 'commenter', notify: false });
  });

  it('a refused expiry keeps its date field, and revoking clears the old message and keeps the focus', async () => {
    await linkViaApi(LAUNCH_PLAN_ID, LINK);
    mountAs(ALEX_ID, [], (req, body) => (req.method === 'PATCH' ? refuse() : body));
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    await userEvent.click(await within(dialog).findByRole('combobox', { name: /^Expiry for link/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Pick a date' }));
    const date = within(dialog).getByLabelText(/^Expiry date for link/) as HTMLInputElement;
    fireEvent.change(date, { target: { value: date.max } });
    await userEvent.click(within(dialog).getByRole('button', { name: /^Set expiry for link/ }));
    await within(dialog).findByRole('alert');
    expect(within(dialog).queryAllByLabelText(/^Expiry date for link/)).toHaveLength(1);

    fireEvent.change(date, { target: { value: '' } });
    await userEvent.click(within(dialog).getByRole('button', { name: /^Set expiry for link/ }));
    expect(await within(dialog).findByText('Pick a date for the expiry.')).toBeTruthy();

    const revoke = within(dialog).getByRole('button', { name: /^Revoke link/ });
    await userEvent.click(revoke);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement === revoke).toBe(true);
    await userEvent.click(revoke);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Yes, revoke' }));
    expect(await within(dialog).findByText('Revoked')).toBeTruthy();
    expect(within(dialog).queryAllByRole('alert')).toHaveLength(0);
    expect(document.activeElement?.textContent).toBe('Share links');
  });

  it('a link shows its audience and state, and no role choice above what the sharer may give', async () => {
    await linkViaApi(LAUNCH_PLAN_ID, { role: 'editor', audience: 'members_and_guests', expiresAt: null });
    await linkViaApi(LAUNCH_PLAN_ID, LINK);
    await linkViaApi(LAUNCH_PLAN_ID, LINK);
    const rewrite: DemoRewrite = (req, body) => {
      if (req.method !== 'GET') return body;
      if (req.path === LAUNCH_PLAN_PATH) {
        const asset = body as AssetResponse;
        return { ...asset, access: { ...asset.access, role: 'commenter', canShare: true } };
      }
      if (!req.path.includes('/share-links')) return body;
      const page = body as ShareLinkPageResponse;
      const [newest, middle, oldest] = page.data;
      return {
        ...page,
        data: [
          { ...newest!, status: 'expired', expiresAt: '2026-12-01T08:00:00.000Z' },
          { ...middle!, status: 'creator_inactive', expiresAt: '2026-12-02T08:00:00.000Z' },
          oldest!,
        ],
      };
    };
    mountAs(ALEX_ID, [], rewrite);
    const dialog = await openShareFromRow(LAUNCH_PLAN);
    expect(await within(dialog).findAllByText(/ · Expired \w+ \d+, \d{4} · /)).toHaveLength(2);
    expect(within(dialog).queryAllByText(/ · Expires /)).toHaveLength(0);
    expect(within(dialog).getByText('Creator no longer has access')).toBeTruthy();
    expect(within(dialog).getByText(/^People and guests in RantAI · No expiry/)).toBeTruthy();
    // Only the live link can change role, and its Editor role is above the sharer's: text, shown once.
    // The expired link can change expiry, which brings it back, so its row warns about that.
    // The link whose creator lost access can be ended, because it works again once they have it back.
    expect(within(dialog).queryAllByRole('combobox', { name: /^Role for link/ })).toHaveLength(0);
    expect(within(dialog).getAllByRole('combobox', { name: /^Expiry for link/ })).toHaveLength(2);
    expect(within(dialog).getByText(/This link has expired\. Setting a new expiry, or choosing No end date/)).toBeTruthy();
    expect(within(dialog).getAllByRole('button', { name: /^Revoke link/ })).toHaveLength(2);
    expect(within(dialog).getAllByText('Editor')).toHaveLength(1);
  });

  it('a file asked for from outside replaces the open one, and its sharing dialog with it', async () => {
    mountAs(ALEX_ID);
    await userEvent.click(await screen.findByText(ROADMAP));
    await screen.findByRole('heading', { level: 2, name: ROADMAP });
    await userEvent.click(screen.getByRole('button', { name: 'Share' }));
    await screen.findByRole('dialog');
    act(() => navigateToEntity!('workspace', LAUNCH_PLAN_ID));
    expect((await screen.findAllByText(LAUNCH_PLAN)).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
    expect(screen.getAllByRole('heading', { level: 1, name: LAUNCH_PLAN }).length).toBeGreaterThan(0);
  });
});
