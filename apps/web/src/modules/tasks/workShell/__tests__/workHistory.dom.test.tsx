import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ProjectScopeMenu } from '../../../../components/layout/ProjectScopeMenu';
import { clearPersistedWorkspace } from '../../../../data/persistence';
import { SEED_PROJECTS, SEED_TASKS, SEED_USERS } from '../../../../data/seedData';
import { useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { installBrowserHistory, type BrowserHistory } from '../../../../test/browserHistory';
import { Providers } from '../../connectedWork/__tests__/harness';
import { WorkShell } from '../WorkShell';

let app: ReturnType<typeof useAchilles>;
let browser: BrowserHistory;

function Probe() {
  app = useAchilles();
  return null;
}

const Q4L = SEED_PROJECTS.find((project) => project.key === 'Q4L')!;
const WEB = SEED_PROJECTS.find((project) => project.key === 'WEB')!;
const PARENT = SEED_TASKS.find((task) => task.key === 'Q4L-201')!;
const EVERYTHING = 'All products & projects';

async function mount(...start: Parameters<typeof installBrowserHistory>) {
  browser = installBrowserHistory(...start);
  render(
    <Providers>
      <Probe />
      <div role="toolbar" aria-label="Top bar">
        <ProjectScopeMenu />
      </div>
      <WorkShell />
    </Providers>,
  );
  await waitFor(() => expect(app.tasks.length).toBeGreaterThan(0), { timeout: 4000 });
  await browser.settle();
}

/** The app starts anew on the same history entries, as after a reload. */
async function reload() {
  const entries = browser.entries();
  browser.restore();
  window.history.replaceState(null, '', '/');
  cleanup();
  await Promise.resolve();
  resetAllStores();
  await mount(...entries);
}

const topBar = () => within(screen.getByRole('toolbar', { name: 'Top bar' }));
const label = () => topBar().getAllByRole('button')[0]!.textContent;
const heading = (name: string) => screen.queryByRole('heading', { name }) !== null;

async function openMenu() {
  fireEvent.click(topBar().getAllByRole('button')[0]!);
  const search = await screen.findByLabelText('Find a product or project');
  await browser.settle();
  return search;
}

async function choose(name: string) {
  await openMenu();
  fireEvent.click(screen.getByRole('button', { name }));
  await browser.settle();
}

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
  clearPersistedWorkspace();
});

afterEach(() => {
  browser.restore();
  window.history.replaceState(null, '', '/');
  cleanup();
});

describe('Work history entries', () => {
  it('keeps a cleared focus when the menu that cleared it, or one opened later, closes', async () => {
    await mount('/', '/tasks?view=all');
    await choose(`Focus and open ${Q4L.name}`);
    expect(label()).toBe(Q4L.name);
    expect(browser.depth()).toBe(2);

    await openMenu();
    const all = screen.getAllByRole('button', { name: EVERYTHING });
    fireEvent.click(all.at(-1)!);
    await browser.settle();
    expect(label()).toBe(EVERYTHING);
    expect(browser.depth()).toBe(2);

    await choose(`Focus and open ${WEB.name}`);
    fireEvent.click(topBar().getByRole('button', { name: 'Clear focus' }));
    await browser.settle();
    fireEvent.keyDown(await openMenu(), { key: 'Escape' });
    await browser.settle();
    expect(screen.queryByLabelText('Find a product or project') === null).toBe(true);
    expect(label()).toBe(EVERYTHING);
    expect(heading(WEB.name)).toBe(true);
    expect(browser.depth()).toBe(3);
  }, 30000);

  it('shows on Back and Forward the page and the label the user had there', async () => {
    const start = `/tasks?project=${WEB.id}`;
    await mount('/', start);
    expect(label()).toBe(EVERYTHING);

    await choose(`Focus and open ${Q4L.name}`);
    expect(label()).toBe(Q4L.name);

    await browser.back();
    expect(browser.address()).toBe(start);
    expect(heading(WEB.name)).toBe(true);
    expect(label()).toBe(EVERYTHING);

    await browser.forward();
    expect(heading(Q4L.name)).toBe(true);
    expect(label()).toBe(Q4L.name);
  }, 30000);

  it('returns to the parent with one Back after adding a child', async () => {
    const parentUrl = `/tasks?item=${PARENT.id}`;
    await mount('/', parentUrl);
    const aside = await screen.findByRole('complementary', { name: `${PARENT.key} details` });
    // Work with a parent shows Parent & children already; otherwise the add row opens it.
    const reveal = within(aside).queryByRole('button', { name: 'Add child work' });
    if (reveal) fireEvent.click(reveal);
    fireEvent.click(within(aside).getByRole('button', { name: 'Add child' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    await browser.settle();
    fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Child item' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await browser.settle();
    const child = app.tasks.find((task) => task.title === 'Child item')!;
    expect(browser.address()).toBe(`/tasks?item=${child.id}`);

    await browser.back();
    expect(browser.address()).toBe(parentUrl);
    expect(screen.queryByRole('complementary', { name: `${PARENT.key} details` }) !== null).toBe(true);
    await browser.back();
    expect(browser.address()).toBe('/');
  }, 30000);

  it('has the same label after a reload', async () => {
    await mount('/', '/tasks?view=all');
    await choose(`Focus on ${WEB.name}`);
    expect(browser.address()).toBe('/tasks?view=all');
    await reload();
    expect(label()).toBe(WEB.name);

    await choose(`Focus and open ${Q4L.name}`);
    await reload();
    expect(heading(Q4L.name)).toBe(true);
    expect(label()).toBe(Q4L.name);
    await browser.back();
    expect(label()).toBe(WEB.name);
    await browser.forward();

    fireEvent.click(topBar().getByRole('button', { name: 'Clear focus' }));
    await browser.settle();
    await reload();
    expect(heading(Q4L.name)).toBe(true);
    expect(label()).toBe(EVERYTHING);
  }, 30000);

  it('ignores a stored focus on a project the viewer cannot see', async () => {
    await mount('/', '/tasks?view=all');
    await choose(`Focus on ${WEB.name}`);
    const [home, entry] = browser.entries();
    const { page } = entry!.state as { page: object };
    browser.restore();
    window.history.replaceState(null, '', '/');
    cleanup();
    await Promise.resolve();
    resetAllStores();
    await mount(home!, { ...entry!, state: { page: { ...page, focus: 'project:gone' } } });
    expect(label()).toBe(EVERYTHING);
  }, 30000);

  it('shows no focus on an entry whose project is gone', async () => {
    const gone = { state: { page: { id: 'earlier', focus: 'project:gone', user: SEED_USERS[0].id } }, url: '/tasks?project=gone' };
    const focused = { state: { page: { id: 'later', focus: `project:${Q4L.id}`, user: SEED_USERS[0].id } }, url: `/tasks?project=${Q4L.id}&tab=overview` };
    await mount(gone, focused);
    expect(label()).toBe(Q4L.name);
    await browser.back();
    expect(browser.address()).toBe('/tasks?project=gone');
    expect(label()).toBe(EVERYTHING);
    await browser.forward();
    expect(label()).toBe(Q4L.name);
    await browser.back();
    await reload();
    expect(label()).toBe(EVERYTHING);
  }, 30000);
});
