// The whole path on the demo door: the real sync client, the demo's document socket and its store.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, waitFor, within, type RenderResult } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { openDocSocket } from '../../../../api/docSocket';
import { createFetchTransport, type Transport } from '../../../../api/http';
import type { RuntimeHandle } from '../../../../api/RuntimeProvider';
import orgFixture from '../../../../demo/fixtures/org.json';
import { createDemoDocSocketClass } from '../../../../demo/docSocket';
import { SESSION_COOKIE } from '../../../../demo/http';
import { DemoStore } from '../../../../demo/store';
import { createDemoFetchWithStore } from '../../../../demo/transport';
import { createBrowserDocDeps } from '../../../../lib/docSync/browserDeps';
import { createDocSessions, type DocSessions } from '../../../../lib/docSync/sessions';
import {
  ALEX_ID,
  JORDAN_ID,
  mountDrive,
  PersonaSwitcher,
  type PageSetters,
} from '../../drive/__tests__/demoDriveHarness';
import { CHOICE_KEY } from '../liveEditor';
import { LAUNCH_ID } from './screenHarness';

// The demo holds a request with a session cookie to the server's rule: it names where it comes from.
const ORIGIN = 'http://localhost:5173';

const tabs: DocSessions[] = [];

afterEach(() => {
  cleanup();
  for (const tab of tabs.splice(0)) tab.destroyAll();
  localStorage.clear();
  sessionStorage.clear();
});

/** One demo server with its own store; each browser tab signs in with a session of its own. */
function server() {
  const store = new DemoStore();
  const demoFetch = createDemoFetchWithStore(store);
  const DemoSocket = createDemoDocSocketClass(store);
  class DocWebSocket extends DemoSocket {
    constructor(url: string) {
      super(url, { headers: { origin: ORIGIN } });
    }
  }
  let signedIn = 0;

  return function openTab(userId: string): RenderResult {
    const token = `doc-screen-${++signedIn}`;
    store.createSession(token, userId, orgFixture.id);
    const inner = createFetchTransport({ fetch: demoFetch, baseUrl: '' });
    const transport: Transport = {
      request: (req) =>
        inner.request({ ...req, headers: { ...req.headers, cookie: `${SESSION_COOKIE}=${token}`, origin: ORIGIN } }),
    };
    const sessions = createDocSessions(
      createBrowserDocDeps({
        transport,
        openSocket: (assetId) =>
          openDocSocket(`ws://demo.invalid/v1/crdt/${encodeURIComponent(assetId)}/ws`, DocWebSocket),
      }),
    );
    tabs.push(sessions);
    const runtime: RuntimeHandle & { loadDocSessions(): Promise<DocSessions> } = {
      router: { auth: transport, forFeature: () => transport, external: () => demoFetch },
      setActingUser: () => {},
      resetDemo: () => {},
      loadDocSessions: () => Promise.resolve(sessions),
    };
    localStorage.setItem(CHOICE_KEY, 'on');
    const page = {} as PageSetters;
    const view = mountDrive(runtime, { extra: <PersonaSwitcher page={page} /> });
    act(() => page.switchToUser(userId));
    act(() => page.openWorkspaceAsset(LAUNCH_ID));
    return view;
  };
}

const screenOf = (view: RenderResult) => view.container.querySelector<HTMLElement>('[data-doc-screen]')!;
const textOf = (view: RenderResult) => screenOf(view).querySelector<HTMLElement>('.ProseMirror')!;
const statusOf = (view: RenderResult) => within(screenOf(view)).getByRole('status').textContent;

async function saved(view: RenderResult): Promise<void> {
  await waitFor(() => expect(textOf(view).getAttribute('contenteditable')).toBe('true'), { timeout: 8000 });
  await waitFor(() => expect(statusOf(view)).toBe('Saved'), { timeout: 8000 });
}

function write(view: RenderResult, words: string): void {
  const { editor } = textOf(view) as unknown as { editor: Editor };
  act(() => void editor.commands.insertContentAt(0, { type: 'paragraph', content: [{ type: 'text', text: words }] }));
}

describe('a shared document on the demo door', () => {
  it('keeps what was typed when the screen is loaded again', async () => {
    const openTab = server();
    const first = openTab(ALEX_ID);
    await saved(first);
    write(first, 'Venue is confirmed for the 12th');
    await saved(first);
    first.unmount();
    for (const tab of tabs.splice(0)) tab.destroyAll();

    const second = openTab(ALEX_ID);
    await saved(second);
    expect(textOf(second).textContent).toContain('Venue is confirmed for the 12th');
  }, 30000);

  it("shows one person's writing on the other person's screen", async () => {
    const openTab = server();
    const alex = openTab(ALEX_ID);
    await saved(alex);
    const jordan = openTab(JORDAN_ID);
    await saved(jordan);
    write(alex, 'Catering needs the head count by Friday');
    await waitFor(() => expect(textOf(jordan).textContent).toContain('Catering needs the head count by Friday'), {
      timeout: 8000,
    });
    write(jordan, 'I will send it on Thursday');
    await waitFor(() => expect(textOf(alex).textContent).toContain('I will send it on Thursday'), { timeout: 8000 });
    expect(screen.getAllByRole('textbox', { name: 'Document text' }).length).toBe(2);
  }, 30000);
});
