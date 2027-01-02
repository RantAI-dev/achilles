// "Download as Word" in a Doc's menu: where it is offered, what it asks for and what it says.
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { ApiError } from '../../../../api/errors';
import type { RuntimeHandle } from '../../../../api/RuntimeProvider';
import type { TransportRequest } from '../../../../api/http';
import { resetAllStores } from '../../../../store/resetRegistry';
import { driveRuntime, mountDrive, resetDemo, type RecordedRequest } from '../../drive/__tests__/demoDriveHarness';

const ENTRY = /Download as Word \(\.docx\)/;
const DOC = 'Q4 Product Launch Plan';
const SERVER = { capabilities: ['workspace', 'docs.export'], migrated: ['workspace'] };

let clicked: string[] = [];
let targets: string[] = [];
let click: { mockRestore: () => void };
beforeEach(() => {
  clicked = [];
  targets = [];
  click = spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(`${this.href} as ${this.download}`);
    targets.push(this.target);
  });
});

afterEach(() => {
  click.mockRestore();
  resetAllStores();
  toast.dismiss();
  cleanup();
  resetDemo();
});

const file = (dropped?: { feature: string; count: number }[]) => ({
  id: 'blob-1',
  format: 'docx',
  filename: `${DOC}.docx`,
  url: 'https://files.example.com/signed',
  urlExpiresAt: '2026-12-24T08:35:00.000Z',
  ...(dropped ? { dropped } : {}),
});

/** The demo door for everything but the export, which `answer` plays. */
function server(recorded: RecordedRequest[], answer: () => Promise<unknown>): RuntimeHandle {
  const demo = driveRuntime(recorded);
  const inner = demo.router.forFeature('workspace');
  const transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      if (!req.path.endsWith('/exports')) return inner.request<T>(req);
      recorded.push({ method: req.method, path: req.path, body: req.body });
      return (await answer()) as T;
    },
  };
  return { ...demo, router: { ...demo.router, forFeature: () => transport } };
}

async function menuOf(title: string) {
  const row = (await screen.findByText(title)).closest('tr, .group') as HTMLElement;
  const trigger = within(row).getByRole('button', { name: 'More actions' });
  await userEvent.click(trigger);
  await screen.findByRole('menuitem', { name: 'Open' });
  return trigger;
}

const entry = () => screen.queryByRole('menuitem', { name: ENTRY });
const exportsOf = (recorded: RecordedRequest[]) => recorded.filter((r) => r.path.endsWith('/exports'));

async function download(answer: () => Promise<unknown>, recorded: RecordedRequest[] = []) {
  mountDrive(server(recorded, answer), { access: SERVER });
  const trigger = await menuOf(DOC);
  await userEvent.click(entry()!);
  return trigger;
}

describe('Download as Word', () => {
  it('offers no Word entry for a document, on a server or the demo door', async () => {
    mountDrive(driveRuntime([]), { access: SERVER });
    await menuOf(DOC);
    expect(entry() === null).toBe(true);
    cleanup();

    mountDrive(driveRuntime([]));
    await menuOf(DOC);
    expect(entry() === null).toBe(true);
  });

  it('the demo shows the entry disabled and says it needs a server', async () => {
    const recorded: RecordedRequest[] = [];
    mountDrive(driveRuntime(recorded));
    await menuOf(DOC);

    expect(entry()!.getAttribute('aria-disabled')).toBe('true');
    expect(entry()!.textContent).toContain('Needs a server');
  });

  it('a server without the capability has no entry, in a hybrid build too', async () => {
    for (const hybrid of [false, true]) {
      mountDrive(driveRuntime([]), { access: { capabilities: ['workspace'], migrated: ['workspace'], hybrid } });
      await menuOf(DOC);
      expect(entry() === null).toBe(true);
      cleanup();
    }
  });

  it('is offered for a Doc only', async () => {
    const recorded: RecordedRequest[] = [];
    const demo = driveRuntime(recorded, (req, body) => {
      if (req.method !== 'GET' || !req.path.startsWith('/v1/workspace/assets')) return body;
      const page = body as { data?: { title: string; kind: string }[] };
      if (!page.data) return body;
      return { ...page, data: page.data.map((a) => (a.title === DOC ? { ...a, kind: 'sheet' } : a)) };
    });
    mountDrive(demo, { access: SERVER });
    await menuOf(DOC);

    expect(entry() === null).toBe(true);
  });

  it('asks for a docx, says it is preparing and keeps the focus on the row', async () => {
    const recorded: RecordedRequest[] = [];
    let finish: (value: unknown) => void = () => {};
    const trigger = await download(() => new Promise((resolve) => (finish = resolve)), recorded);

    expect(await screen.findByText(`Preparing “${DOC}” for Word…`)).toBeTruthy();
    const [sent] = exportsOf(recorded);
    expect(sent.method).toBe('POST');
    expect(sent.path).toMatch(/^\/v1\/docs\/[^/]+\/exports$/);
    expect(sent.body).toEqual({ format: 'docx' });
    await waitFor(() => expect(document.activeElement === trigger).toBe(true));
    expect(clicked).toEqual([]);

    // Asked again while it runs, nothing new starts.
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole('menuitem', { name: ENTRY }));
    expect(exportsOf(recorded)).toHaveLength(1);

    await act(async () => finish(file()));
    expect(await screen.findByText(`“${DOC}” is ready as a Word file.`)).toBeTruthy();
    expect(screen.getByText('Nothing was left out.')).toBeTruthy();
    expect(clicked).toEqual([`https://files.example.com/signed as ${DOC}.docx`]);
    expect(targets).toEqual(['_blank']);
  });

  it('names what was left out', async () => {
    await download(async () =>
      file([
        { feature: 'comments', count: 3 },
        { feature: 'images', count: 1 },
        { feature: 'internalLinks', count: 2 },
      ])
    );

    const rows = await screen.findByText('Some content was left out or changed:');
    const list = rows.parentElement!.querySelectorAll('li');
    expect([...list].map((li) => li.textContent)).toEqual(['Comments3', 'Pictures1', 'Links to other pages2']);
  });

  it.each([
    ['payload_too_large', 'This document is too large for a Word file. Shorten the text or remove some pictures, then try again.'],
    ['not_found', 'This document is no longer available to you.'],
    ['unavailable', 'The server is busy or cannot be reached. Try again in a moment.'],
    ['rate_limited', 'Too many downloads. Wait a moment, then try again.'],
    ['a_code_from_later', 'Something went wrong. Try again.'],
  ])('says %s in its own words, and can be asked again', async (code, words) => {
    const recorded: RecordedRequest[] = [];
    const trigger = await download(async () => {
      throw new ApiError({ status: 400, code, message: 'server text' });
    }, recorded);

    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.getByText(`“${DOC}” was not downloaded.`)).toBeTruthy();
    expect(screen.queryByText('server text') === null).toBe(true);
    expect(clicked).toEqual([]);

    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole('menuitem', { name: ENTRY }));
    await waitFor(() => expect(exportsOf(recorded)).toHaveLength(2));
  });

  it('gives the file to nobody after a sign-out', async () => {
    let finish: (value: unknown) => void = () => {};
    await download(() => new Promise((resolve) => (finish = resolve)));
    await screen.findByText(`Preparing “${DOC}” for Word…`);

    act(() => resetAllStores());
    await act(async () => finish(file()));

    expect(clicked).toEqual([]);
    expect(screen.queryByText(`“${DOC}” is ready as a Word file.`) === null).toBe(true);
  });
});
