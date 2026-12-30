import { afterEach, beforeEach, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AccessProvider } from '../../../../api/AccessProvider';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { createAppRuntime } from '../../../../api/runtime';
import { API_ONLY } from '../../../../auth/__tests__/fakeServer';
import { ProjectScopeMenu } from '../../../../components/layout/ProjectScopeMenu';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { emptyDataSource } from '../../../../data/emptySnapshot';
import { AchillesProvider } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { installBrowserHistory, type BrowserHistory } from '../../../../test/browserHistory';
import { ServerWork } from '../ServerWork';
import { createMockServer, PROJECT_1, PROJECT_2 } from '../items/__tests__/mockServer';

const EVERYTHING = 'All products & projects';
const FOCUSED_FIRST = `/tasks?project=${PROJECT_1}&tab=overview`;
const SECOND = `/tasks?project=${PROJECT_2}`;

let browser: BrowserHistory;

async function mount(...start: Parameters<typeof installBrowserHistory>) {
  const server = createMockServer();
  const runtime = createAppRuntime(API_ONLY, null, { fetch: server.fetch });
  runtime.setCapabilities(['tasks']);
  browser = installBrowserHistory(...start);
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <RuntimeProvider runtime={runtime}>
      <AccessProvider config={API_ONLY} capabilities={['tasks']}>
        <AchillesProvider dataSource={emptyDataSource(server.me)}>
          <TooltipProvider>
            <div role="toolbar" aria-label="Top bar"><ProjectScopeMenu /></div>
            <ServerWork />
          </TooltipProvider>
        </AchillesProvider>
      </AccessProvider>
    </RuntimeProvider>
  </QueryClientProvider>);
  await browser.settle();
}

async function leave() {
  browser.restore();
  window.history.replaceState(null, '', '/');
  cleanup();
  await Promise.resolve();
  resetAllStores();
}

const topBar = () => within(screen.getByRole('toolbar', { name: 'Top bar' }));
const trigger = () => topBar().getAllByRole('button')[0]!;
const labelIs = (name: string) => waitFor(() => expect(trigger().textContent).toBe(name));

async function choose(name: string) {
  fireEvent.click(trigger());
  const button = await screen.findByRole('button', { name });
  await browser.settle();
  fireEvent.click(button);
  await browser.settle();
}

beforeEach(() => resetAllStores());
afterEach(leave);

it('gives Focus and open and Edit project the entry of the menu', async () => {
  await mount('/', '/tasks?view=all');
  await choose('Focus and open Q4 Launch');
  expect(browser.address()).toBe(FOCUSED_FIRST);
  await choose('Edit Website');
  expect(browser.address()).toBe(`${SECOND}&tab=settings`);
  expect(browser.depth()).toBe(3);

  await browser.back();
  expect(browser.address()).toBe(FOCUSED_FIRST);
  await browser.back();
  expect(browser.address()).toBe('/tasks?view=all');
}, 20000);

it('shows on Back, on Forward and after a reload the label the user had on that entry', async () => {
  await mount('/', SECOND);
  await labelIs(EVERYTHING);
  await choose('Focus and open Q4 Launch');
  await labelIs('Q4 Launch');

  await browser.back();
  expect(browser.address()).toBe(SECOND);
  await labelIs(EVERYTHING);
  await browser.forward();
  expect(browser.address()).toBe(FOCUSED_FIRST);
  await labelIs('Q4 Launch');

  let entries = browser.entries();
  await leave();
  await mount(...entries);
  await labelIs('Q4 Launch');

  fireEvent.click(topBar().getByRole('button', { name: 'Clear focus' }));
  await browser.settle();
  entries = browser.entries();
  await leave();
  await mount(...entries);
  await labelIs(EVERYTHING);
}, 20000);

it('drops a stored focus on a project that the server no longer lists', async () => {
  await mount('/', '/tasks?view=all');
  await choose('Focus on Website');
  const [home, entry] = browser.entries();
  const { page } = entry!.state as { page: object };
  await leave();
  await mount(home!, { ...entry!, state: { page: { ...page, focus: 'project:gone' } } });
  await labelIs(EVERYTHING);
}, 20000);
