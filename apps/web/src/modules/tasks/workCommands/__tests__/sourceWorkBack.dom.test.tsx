import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { AccessProvider } from '../../../../api/AccessProvider';
import type { Conversation } from '../../../../api/clients/chat';
import { demoRuntime } from '../../../../api/demoRuntime';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { API_ONLY, envelope, ME, scriptedRuntime, type Route } from '../../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { emptyDataSource } from '../../../../data/emptySnapshot';
import { clearPersistedWorkspace } from '../../../../data/persistence';
import { AchillesProvider } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { installBrowserHistory, type BrowserHistory } from '../../../../test/browserHistory';
import { ChatWorkProvider, useChatMessageWorkMenu } from '../../../chat/ChatWorkBridge';
import { Providers } from '../../connectedWork/__tests__/harness';

const CONV_ID = '0193b2c4-4444-7444-8444-444444444401';
const ROOM = `/chat/${CONV_ID}`;
const CONVERSATION = { id: CONV_ID, kind: 'channel', name: 'Product Team' } as unknown as Conversation;
const CAPABILITIES = ['tasks', 'chat', 'contacts'];

let browser: BrowserHistory;

function Message() {
  const menu = useChatMessageWorkMenu('0193b2c4-4444-7444-8444-444444444402');
  return (
    <>
      <button type="button" onClick={() => menu?.onCreate?.()}>Open create</button>
      <button type="button" onClick={() => menu?.onLink?.()}>Open link</button>
    </>
  );
}

const chat = (
  <ChatWorkProvider conversation={CONVERSATION}>
    <Message />
  </ChatWorkProvider>
);

function onServer(ui: ReactNode, routes: Record<string, Route> = {}) {
  const page = (data: unknown[]) => () => Response.json({ data, nextCursor: null });
  const { runtime } = scriptedRuntime({
    'GET /v1/projects?limit=100': page([]),
    'GET /v1/contacts/directory?limit=200': page([]),
    'GET /v1/work-items?limit=100': page([]),
    [`GET /v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId=${CONV_ID}&includeParts=true&limit=100`]: page([]),
    ...routes,
  }, { migrated: CAPABILITIES });
  runtime.setCapabilities(CAPABILITIES);
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={CAPABILITIES} migrated={CAPABILITIES}>
          <AchillesProvider dataSource={emptyDataSource(ME)}>
            <TooltipProvider>{ui}</TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

async function open(name: string) {
  fireEvent.click(await screen.findByRole('button', { name }));
  const dialog = await screen.findByRole('dialog');
  await browser.settle();
  return dialog;
}

const closed = () => waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
  clearPersistedWorkspace();
  browser = installBrowserHistory('/chat', ROOM);
});

afterEach(() => {
  cleanup();
  browser.restore();
});

describe('Create work and Link existing work from a chat message', () => {
  for (const [mode, ui] of [
    ['demo', () => <Providers>{chat}</Providers>],
    ['server', () => onServer(chat)],
  ] as const) {
    it(`leave no history entry behind when they close (${mode})`, async () => {
      render(ui());
      for (const opener of ['Open create', 'Open link']) {
        const dialog = await open(opener);
        expect(browser.depth()).toBe(2);
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
        await closed();
        await browser.settle();
        expect(browser.depth()).toBe(1);

        await open(opener);
        await browser.back();
        await closed();
        expect(browser.address()).toBe(ROOM);
        expect(browser.depth()).toBe(1);
      }
      await browser.back();
      expect(browser.address()).toBe('/chat');
    }, 20000);
  }

  it('stay open on Back while the request runs, and keep the text when it fails', async () => {
    let answer = (_: Response) => {};
    render(onServer(chat, {
      'POST /v1/work-captures': () => new Promise<Response>((resolve) => { answer = resolve; }),
    }));
    const dialog = await open('Open create');
    const title = () => within(screen.getByRole('dialog')).getByLabelText('Title') as HTMLInputElement;
    fireEvent.change(title(), { target: { value: 'Slow item' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await browser.settle();

    await browser.back();
    expect(title().value).toBe('Slow item');
    expect(browser.depth()).toBe(2);

    answer(envelope(503, 'unavailable', { message: 'Work is busy. Try again.' }));
    expect((await within(screen.getByRole('dialog')).findByRole('alert')).textContent).toContain('Work is busy.');
    expect(title().value).toBe('Slow item');

    await browser.back();
    await closed();
    expect(browser.address()).toBe(ROOM);
  }, 20000);
});
