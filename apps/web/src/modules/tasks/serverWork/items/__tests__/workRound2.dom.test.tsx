import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { expectAbsent } from '../../../../../test/expectAbsent';
import { renderServerItems } from './harness';
import {
  createMockServer,
  GUEST_ID,
  MEMBER_ID,
  PROJECT_2,
  STANDALONE_ID,
  TASK_ID,
} from './mockServer';

const realIntersectionObserver = globalThis.IntersectionObserver;

afterEach(() => {
  globalThis.IntersectionObserver = realIntersectionObserver;
  resetAllStores();
});

function pasteInto(target: Element, options: { text?: string; files?: File[] }) {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
  const files = options.files ?? [];
  Object.defineProperty(event, 'clipboardData', {
    value: {
      files,
      items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
      getData(type: string) {
        return type === 'text/plain' ? (options.text ?? '') : '';
      },
    },
  });
  fireEvent(target, event);
}

function apiCalls(server: ReturnType<typeof createMockServer>, method: string, prefix: string) {
  return server.requests.filter(
    (req) =>
      req.method === method &&
      (prefix.endsWith('/') ? req.pathname.startsWith(prefix) : req.pathname === prefix),
  );
}

describe('Server Work round-2 review fixes', () => {
  it('keeps CreateWorkDialog open on Escape inside contenteditable and cleans up blobs on cancel, keeps on failed create', async () => {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
    const server = createMockServer();
    renderServerItems(server);

    fireEvent.click(await screen.findByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    const desc = await within(dialog).findByRole('textbox', { name: 'Description' });

    // Point 2: Escape inside contenteditable Description does not close the create dialog.
    desc.focus();
    fireEvent.keyDown(desc, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'New work' })).toBeTruthy();

    // Upload a blob, then fail create: blob must NOT be deleted so the user can retry.
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Retry image' } });
    pasteInto(desc, { files: [new File([new Uint8Array([137, 80, 78, 71])], 'keep.png', { type: 'image/png' })] });
    await waitFor(() => expect(within(dialog).getByAltText('keep.png')).toBeTruthy());

    server.setIntercept((req) =>
      req.method === 'POST' && req.pathname === '/v1/work-items'
        ? server.apiError(503, 'unavailable', 'Try again.')
        : null,
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(apiCalls(server, 'DELETE', '/v1/blobs/')).toHaveLength(0);

    // Closing dialog without creating cancels the uncommitted blob.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog', { name: 'New work' })));
    await waitFor(() => expect(apiCalls(server, 'DELETE', '/v1/blobs/')).toHaveLength(1));
  }, 20000);

  it('does not overwrite user edits typed while post-save invalidate is still in flight', async () => {
    const server = createMockServer();
    let releaseList!: () => void;
    let holdNextList = false;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    server.setIntercept(async (req) => {
      if (holdNextList && req.method === 'GET' && req.pathname === '/v1/work-items') {
        await listGate;
      }
      return null;
    });

    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    const title = (await within(aside).findByLabelText('Title')) as HTMLTextAreaElement;
    fireEvent.change(title, { target: { value: 'First save' } });
    holdNextList = true;
    fireEvent.click(within(aside).getByRole('button', { name: 'Save changes' }));

    // Wait for PATCH to finish and the saved notice to appear before invalidate finishes.
    expect(await within(aside).findByText('Changes saved.')).toBeTruthy();
    fireEvent.change(within(aside).getByLabelText('Title'), { target: { value: 'Typed during invalidate' } });
    releaseList();
    await act(async () => {
      await listGate;
    });
    expect((within(aside).getByLabelText('Title') as HTMLTextAreaElement).value).toBe('Typed during invalidate');
  }, 15000);

  it('closes mention list on Ctrl+Enter, ignores repeat/double submit, preserves drafts per item, auto-grows and renders avatars', async () => {
    const server = createMockServer();
    const user = userEvent.setup();
    const view = renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    const box = (await within(aside).findByLabelText('Comment')) as HTMLTextAreaElement;

    // Point 14 & 15: auto-grow up to 192px, scroll beyond, shrink on empty, and vertical centering.
    expect(box.className).toContain('my-auto');
    Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 96 });
    fireEvent.change(box, { target: { value: 'Line 1\nLine 2\nLine 3' } });
    expect(box.style.height).toBe('96px');
    expect(box.style.overflowY).toBe('hidden');
    Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 300 });
    fireEvent.change(box, { target: { value: 'Many lines\n'.repeat(12) } });
    expect(box.style.height).toBe('192px');
    expect(box.style.overflowY).toBe('auto');
    fireEvent.change(box, { target: { value: '' } });
    expect(box.style.height).toBe('');

    // Point 15, 16 & 18: mention options have 44px phone height, xs UserAvatar, and role="status" when empty.
    await user.type(box, '@zzznobody');
    await waitFor(() =>
      expect(
        screen.getAllByRole('status').some((el) => /No people found|Searching/.test(el.textContent ?? '')),
      ).toBe(true),
    );
    await user.clear(box);
    await user.type(box, 'Check @Jor');
    const listbox = await screen.findByRole('listbox', { name: 'People to mention' });
    const opt = within(listbox).getByRole('option');
    expect(opt.className).toContain('max-md:min-h-11');
    expect(opt.querySelector('.user-avatar')).toBeTruthy();

    // Point 11: pick mention, switch to another item in place, switch back: text + mention stay together.
    await user.keyboard('{Enter}');
    expect(box.value).toContain('@Jordan Member ');
    act(() => view.openItem(STANDALONE_ID));
    const otherAside = await screen.findByRole('complementary', { name: 'WRK-4 details' });
    expect(((await within(otherAside).findByLabelText('Comment')) as HTMLTextAreaElement).value).toBe('');
    act(() => view.openItem(TASK_ID));
    const restoredAside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    const restoredBox = (await within(restoredAside).findByLabelText('Comment')) as HTMLTextAreaElement;
    expect(restoredBox.value).toContain('@Jordan Member ');

    // Point 7: repeat keydown and rapid double Ctrl+Enter post only once.
    fireEvent.keyDown(restoredBox, { key: 'Enter', ctrlKey: true, repeat: true });
    expect(apiCalls(server, 'POST', `/v1/work-items/${TASK_ID}/comments`)).toHaveLength(0);
    fireEvent.keyDown(restoredBox, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(restoredBox, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(apiCalls(server, 'POST', `/v1/work-items/${TASK_ID}/comments`)).toHaveLength(1));
    expect(apiCalls(server, 'POST', `/v1/work-items/${TASK_ID}/comments`)[0]!.body).toEqual({
      body: 'Check @Jordan Member',
      mentionIds: [MEMBER_ID],
    });
    expect(restoredBox.value).toBe('');

    // Point 6: typing "@Jor" (leaving listbox open) then pressing Ctrl+Enter closes the listbox over the empty box.
    await user.type(restoredBox, 'Hello @Jor');
    await screen.findByRole('listbox', { name: 'People to mention' });
    fireEvent.keyDown(restoredBox, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(apiCalls(server, 'POST', `/v1/work-items/${TASK_ID}/comments`)).toHaveLength(2));
    await waitFor(() => expectAbsent(screen.queryByRole('listbox', { name: 'People to mention' })));
  }, 25000);

  it('re-requests download URL on image Retry after failure instead of reusing stale cache', async () => {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
    const server = createMockServer();
    // Pre-register a blob on TASK_ID and point description at it.
    const init = await server.fetch('/v1/blobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'a.png', contentType: 'image/png', sizeBytes: 4, sha256: '0'.repeat(64) }),
    });
    const { blob } = (await init.json()) as { blob: { id: string } };
    await server.fetch(`/v1/blobs/${blob.id}/complete`, { method: 'POST' });
    await server.fetch(`/v1/work-items/${TASK_ID}/images`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blobId: blob.id }),
    });
    server.state.details.get(TASK_ID)!.description = `![retry-pic](/v1/blobs/${blob.id})`;

    // First image download fetch fails (simulating expired signed URL); second succeeds.
    let downloadFetches = 0;
    server.setIntercept((req) => {
      if (req.method === 'GET' && req.pathname === `/demo-downloads/${blob.id}`) {
        downloadFetches += 1;
        if (downloadFetches === 1) return new Response(null, { status: 403 });
      }
      return null;
    });

    renderServerItems(server, { props: { itemId: TASK_ID } });
    const aside = await screen.findByRole('complementary', { name: 'WRK-2 details' });
    const retryBtn = await within(aside).findByRole('button', { name: 'Retry' });
    const resolveCallsBefore = apiCalls(server, 'GET', `/v1/work-items/${TASK_ID}/images/${blob.id}/download`).length;
    expect(resolveCallsBefore).toBe(1);

    fireEvent.click(retryBtn);
    await waitFor(() =>
      expect(apiCalls(server, 'GET', `/v1/work-items/${TASK_ID}/images/${blob.id}/download`).length).toBeGreaterThan(
        resolveCallsBefore,
      ),
    );
    expect(await within(aside).findByAltText('retry-pic')).toBeTruthy();
  }, 15000);

  it('mock server enforces real-server refusals for mentions, images, guests, archives and 20k char limit', async () => {
    const server = createMockServer();
    // Guest cannot read company-project TASK_ID -> excluded from mention-candidates and refused in mentionIds.
    const candRes = await server.fetch(`/v1/work-items/${TASK_ID}/mention-candidates`);
    const cands = (await candRes.json()) as { data: { id: string }[] };
    expect(cands.data.some((p) => p.id === GUEST_ID)).toBe(false);
    const badMention = await server.fetch(`/v1/work-items/${TASK_ID}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Hi', mentionIds: [GUEST_ID] }),
    });
    expect(badMention.status).toBe(400);

    // Private project item: MEMBER_ID cannot read PROJECT_2 -> refused as candidate & mentionId.
    const priv = server.state.details.get(STANDALONE_ID)!;
    priv.projectId = PROJECT_2;
    const privCands = (await (await server.fetch(`/v1/work-items/${STANDALONE_ID}/mention-candidates`)).json()) as {
      data: { id: string }[];
    };
    expect(privCands.data.some((p) => p.id === MEMBER_ID)).toBe(false);

    // Wrong image MIME type refused on /images and on POST /work-items.
    const txtInit = await server.fetch('/v1/blobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'a.txt', contentType: 'text/plain', sizeBytes: 4, sha256: '0'.repeat(64) }),
    });
    const { blob: txtBlob } = (await txtInit.json()) as { blob: { id: string } };
    await server.fetch(`/v1/blobs/${txtBlob.id}/complete`, { method: 'POST' });
    expect(
      (
        await server.fetch(`/v1/work-items/${TASK_ID}/images`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ blobId: txtBlob.id }),
        })
      ).status,
    ).toBe(400);

    // Unknown imageBlobIds and >20,000 char description refused.
    expect(
      (
        await server.fetch('/v1/work-items', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Bad blob',
            typeKey: 'task',
            assigneeId: MEMBER_ID,
            imageBlobIds: ['11111111-1111-4111-8111-999999999999'],
          }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await server.fetch('/v1/work-items', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Too long',
            typeKey: 'task',
            assigneeId: MEMBER_ID,
            description: 'a'.repeat(20_001),
          }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await server.fetch(`/v1/work-items/${TASK_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedVersion: 1, changes: { description: 'a'.repeat(20_001) } }),
        })
      ).status,
    ).toBe(400);

    // Archived item refuses image registration.
    const pngInit = await server.fetch('/v1/blobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'a.png', contentType: 'image/png', sizeBytes: 4, sha256: '0'.repeat(64) }),
    });
    const { blob: pngBlob } = (await pngInit.json()) as { blob: { id: string } };
    await server.fetch(`/v1/blobs/${pngBlob.id}/complete`, { method: 'POST' });
    server.state.details.get(TASK_ID)!.isArchived = true;
    expect(
      (
        await server.fetch(`/v1/work-items/${TASK_ID}/images`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ blobId: pngBlob.id }),
        })
      ).status,
    ).toBe(409);

    // Guest refused on image registration.
    const guestServer = createMockServer({ role: 'guest' });
    guestServer.state.details.get(TASK_ID)!.assigneeId = GUEST_ID;
    expect(
      (
        await guestServer.fetch(`/v1/work-items/${TASK_ID}/images`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ blobId: pngBlob.id }),
        })
      ).status,
    ).toBe(403);
  });
});
