// How one version of a Doc is drawn read-only (plan rules P9 and P14).
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as Y from 'yjs';
import { ApiError } from '../../../../api/errors';
import type { Transport, TransportRequest } from '../../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../../api/RuntimeProvider';
import DocVersionPreview from '../DocVersionPreview';

const ASSET = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const BLOB = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90';
const BROKEN_BLOB = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d91';
const PERSON = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d92';
const NOTE =
  'This is the saved document. The prototype editor keeps its own text, so restoring changes the saved document, not what you see in the prototype.';

type Attrs = Record<string, unknown>;
type Build = (parent: Y.XmlFragment) => void;

const el = (name: string, attrs: Attrs = {}, ...children: Build[]): Build => (parent) => {
  const element = new Y.XmlElement(name);
  parent.insert(parent.length, [element]);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value as string);
  for (const child of children) child(element);
};
const text = (...runs: [string, Attrs?][]): Build => (parent) => {
  const node = new Y.XmlText();
  parent.insert(parent.length, [node]);
  for (const [value, format] of runs) node.insert(node.length, value, format ?? {});
};
const para = (value: string, format?: Attrs) => el('paragraph', {}, text([value, format]));
const heading = (level: number, value: string) => el('heading', { level }, text([value]));

function stateOf(...blocks: Build[]): Uint8Array {
  const doc = new Y.Doc();
  doc.transact(() => blocks.forEach((block) => block(doc.getXmlFragment('default'))));
  return Y.encodeStateAsUpdate(doc);
}

const realObserver = globalThis.IntersectionObserver;
const realSocket = globalThis.WebSocket;
let sockets = 0;

beforeEach(() => {
  // Without an observer an image is near at once.
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
  sockets = 0;
  globalThis.WebSocket = class {
    constructor() {
      sockets += 1;
    }
  } as unknown as typeof WebSocket;
});
afterEach(() => {
  globalThis.IntersectionObserver = realObserver;
  globalThis.WebSocket = realSocket;
});

function draw(state: Uint8Array, { prototypeNote = false } = {}) {
  const requests: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      if (req.path.includes(BROKEN_BLOB)) throw new ApiError({ status: 404, code: 'not_found', message: 'm' });
      return { url: 'https://cdn.test/site.png', contentType: 'image/png' } as T;
    },
  };
  const runtime: RuntimeHandle = {
    router: { auth: transport, forFeature: () => transport, external: () => () => Promise.reject(new Error('none')) },
    setActingUser: () => {},
    resetDemo: () => {},
  };
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <DocVersionPreview assetId={ASSET} state={state} prototypeNote={prototypeNote} />
      </RuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...view, requests };
}

const image = (blob: string, attrs: Attrs = {}) => el('image', { src: `/v1/blobs/${blob}`, ...attrs });

describe('a Doc version', () => {
  it('draws every node and mark of the schema, and nothing in it can be edited', async () => {
    const row = (cell: string, value: string) => el('tableRow', {}, el(cell, { colspan: 2, rowspan: 1 }, para(value)));
    const { container } = draw(
      stateOf(
        heading(1, 'One'),
        heading(2, 'Two'),
        heading(3, 'Three'),
        heading(4, 'Four'),
        heading(6, 'Six'),
        el(
          'paragraph',
          {},
          text(['bold', { bold: {} }], ['italic', { italic: {} }], ['strike', { strike: {} }]),
          text(['under', { underline: {} }], ['mono', { code: {} }]),
          text(['the ', { link: { href: 'https://example.com/plan' } }], ['plan', { link: { href: 'https://example.com/plan' }, bold: {} }]),
          el('hardBreak'),
          el('mention', { id: PERSON, label: 'Maya Patel', mentionSuggestionChar: '@' }),
        ),
        el('blockquote', {}, para('quoted')),
        el('bulletList', {}, el('listItem', {}, para('bullet'))),
        el('orderedList', { start: 3 }, el('listItem', {}, para('third'))),
        el(
          'taskList',
          {},
          el('taskItem', { checked: true }, para('Ship it')),
          el('taskItem', { checked: false }, para('Tell sales')),
        ),
        el('codeBlock', { language: 'rust' }, text(['let a = 1;'])),
        el('horizontalRule'),
        el('table', {}, row('tableHeader', 'Owner'), row('tableCell', 'Jordan')),
        image(BLOB, { alt: 'Site plan', width: 640, height: 360 }),
      ),
    );

    expect((await screen.findByRole('heading', { level: 3 })).textContent).toBe('One');
    expect(screen.getByRole('heading', { level: 4 }).textContent).toBe('Two');
    expect(screen.getByRole('heading', { level: 5 }).textContent).toBe('Three');
    expect(screen.getAllByRole('heading', { level: 6 }).map((h) => h.textContent)).toEqual(['Four', 'Six']);
    for (const [tag, value] of [['strong', 'bold'], ['em', 'italic'], ['s', 'strike'], ['u', 'under'], ['code', 'mono']]) {
      expect(container.querySelector(tag)!.textContent).toBe(value);
    }

    const links = screen.getAllByRole('link');
    expect(links.length).toBe(1);
    expect(links[0].textContent).toBe('the plan');
    expect(links[0].getAttribute('href')).toBe('https://example.com/plan');
    expect(links[0].getAttribute('target')).toBe('_blank');
    expect(links[0].getAttribute('rel')).toBe('noopener noreferrer nofollow');

    expect(container.querySelector('br') !== null).toBe(true);
    expect(screen.getByText('@Maya Patel')).toBeTruthy();
    expect(container.querySelector('blockquote')!.textContent).toBe('quoted');
    expect(container.querySelector('ul li')!.textContent).toBe('bullet');
    expect(container.querySelector('ol')!.getAttribute('start')).toBe('3');

    const done = screen.getByRole('checkbox', { name: 'Ship it' });
    const open = screen.getByRole('checkbox', { name: 'Tell sales' });
    expect([done.getAttribute('aria-checked'), open.getAttribute('aria-checked')]).toEqual(['true', 'false']);
    await userEvent.click(open);
    expect(open.getAttribute('aria-checked')).toBe('false');

    expect(container.querySelector('pre code')!.textContent).toBe('let a = 1;');
    expect(container.querySelector('hr') !== null).toBe(true);
    const table = screen.getByRole('table');
    expect(table.parentElement!.className).toContain('overflow-x-auto');
    expect(within(table).getByRole('columnheader').getAttribute('colspan')).toBe('2');
    expect(within(table).getByRole('cell').textContent).toBe('Jordan');

    const picture = await screen.findByRole('img', { name: 'Site plan' });
    await waitFor(() => expect(picture.ownerDocument.querySelector('img')?.getAttribute('src')).toBe('https://cdn.test/site.png'));
    expect(container.querySelector('[contenteditable], textarea, input:not([aria-hidden])') === null).toBe(true);
    expect(sockets).toBe(0);
  }, 20000);

  it('gives no link to a refused scheme', async () => {
    const { container } = draw(stateOf(para('press here', { link: { href: 'javascript:alert(1)' } })));
    expect(await screen.findByText('press here')).toBeTruthy();
    expect(container.querySelector('a, [href]') === null).toBe(true);
  });

  it('asks the asset for an image, keeps a box of its size, and names one that does not load', async () => {
    const { requests } = draw(
      stateOf(image(BLOB, { width: 640, height: 360 }), image(BROKEN_BLOB, { alt: 'Floor plan' }), image(BROKEN_BLOB)),
    );
    expect(await screen.findByRole('img', { name: 'Floor plan' })).toBeTruthy();
    expect(await screen.findByRole('img', { name: 'Image not available' })).toBeTruthy();
    expect(requests.map((req) => req.path)).toContain(`/v1/workspace/assets/${ASSET}/images/${BLOB}/download`);
    const shown = await waitFor(() => {
      const found = document.querySelector('img');
      if (!found) throw new Error('not drawn yet');
      return found;
    });
    expect([shown.getAttribute('width'), shown.getAttribute('height')]).toEqual(['640', '360']);
    fireEvent.error(shown);
    await waitFor(() => expect(screen.getAllByRole('img', { name: 'Image not available' }).length).toBe(2));
  });

  it('draws 300 blocks at a time', async () => {
    draw(stateOf(...Array.from({ length: 650 }, (_, i) => para(`line ${i + 1}`))));
    await screen.findByText('line 300');
    expect(screen.queryByText('line 301') === null).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(screen.getByText('line 600')).toBeTruthy();
    expect(screen.queryByText('line 601') === null).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(screen.getByText('line 650')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show more' }) === null).toBe(true);
    await waitFor(() => expect(document.activeElement?.textContent).toBe('line 601'));
  }, 30000);

  it('starts with the note when the prototype editor is on screen', async () => {
    draw(stateOf(para('Saved text')), { prototypeNote: true });
    await screen.findByText('Saved text');
    const note = screen.getByRole('note');
    expect(note.textContent).toBe(NOTE);
    expect(note.compareDocumentPosition(screen.getByText('Saved text')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says a state that does not decode cannot be shown', async () => {
    draw(Uint8Array.from([9, 9, 9, 9]));
    expect(await screen.findByText("This version can't be shown here. You can still restore it.")).toBeTruthy();
  });
});
