import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../lib/phone';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { expectAbsent } from '../../../test/expectAbsent';
import { GrowingText } from '../taskDetailParts';
import { useTaskPageOpen } from '../taskPageState';
import { TasksModule } from '../TasksModule';
import { requestOpenWorkItem } from '../workShell/workNavStore';

type Store = ReturnType<typeof useAchilles>;
let store: Store;
let pageFlag = false;
const Probe = () => {
  store = useAchilles();
  pageFlag = useTaskPageOpen();
  return null;
};

const mount = (ui: React.ReactNode) =>
  render(
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <TooltipProvider>
        <Probe />
        {ui}
      </TooltipProvider>
    </AchillesProvider>
  );

// Role queries over the seeded workspace are slow, so the page is found by its selector.
const taskPage = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label$="details"]');
const backButton = () => taskPage()!.querySelector<HTMLElement>('button[aria-label^="Back to"]')!;
const commentBox = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment"]')!;
const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));

const realMatchMedia = window.matchMedia;
const realObserver = globalThis.ResizeObserver;
let observers: { el?: Element; run: () => void }[] = [];
beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: query === PHONE_QUERY,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
afterAll(() => {
  window.matchMedia = realMatchMedia;
});
beforeEach(() => {
  observers = [];
});
afterEach(() => {
  globalThis.ResizeObserver = realObserver;
  act(() => resetAllStores());
});

const ready = async () => {
  await waitFor(() => expect(store.tasks.length).toBeGreaterThan(0), { timeout: 4000 });
  return store.tasks.find((t) => t.assigneeId === store.currentUser.id && t.projectId && t.status === 'todo')!;
};

it('a growing text measures again when its width changes', () => {
  globalThis.ResizeObserver = class {
    entry: { el?: Element; run: () => void };
    constructor(run: () => void) {
      this.entry = { run };
      observers.push(this.entry);
    }
    observe(el: Element) {
      this.entry.el = el;
    }
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  render(<GrowingText aria-label="Title" value="A title" onChange={() => {}} />);
  const box = screen.getByLabelText('Title');
  Object.defineProperties(box, { clientWidth: { value: 200, configurable: true }, scrollHeight: { value: 63, configurable: true } });
  act(() => observers[0].run());
  expect(box.style.height).toBe('63px');
});

describe('a phone task page in the Tasks module', () => {
  const start = async () => {
    mount(<TasksModule />);
    const task = await ready();
    act(() => {
      store.setTaskScope('my');
      store.setTasksFilter('all');
    });
    const row = () => [...document.querySelectorAll<HTMLElement>('[data-open-task]')].find((b) => b.textContent === task.title)!;
    await waitFor(() => expect(row() !== undefined).toBe(true));
    return { task, row };
  };
  const root = () => document.querySelector<HTMLElement>('[tabindex="-1"].h-full')!;

  it('opens WorkItemInspector with Markdown edit and mention comments from My work and notifications', async () => {
    const { task, row } = await start();
    fireEvent.click(row());
    const page = taskPage()!;
    expect(page.parentElement === document.body).toBe(true);
    // Under the watermark and the call, which stay reachable, so the page is not modal.
    expect(page.className).toContain('z-20');
    expect(page.hasAttribute('aria-modal')).toBe(false);
    expect(within(page).getByRole('button', { name: 'Edit' })).toBeTruthy();
    expect(commentBox().placeholder).toContain('@ to mention');

    // Opening another item via notification target navigation also renders WorkItemInspector on phones.
    const other = store.tasks.find((t) => t.projectId === task.projectId && t.id !== task.id)!;
    act(() => requestOpenWorkItem(other.id));
    await waitFor(() => expect(taskPage()!.getAttribute('aria-label')).toContain(other.key ?? other.title));
    expect(within(taskPage()!).getByRole('button', { name: 'Edit' })).toBeTruthy();
  });

  it('keeps a typed comment when the page closes, for that task only, then empties and announces it once posted', async () => {
    const { task, row } = await start();
    fireEvent.click(row());
    fireEvent.change(commentBox(), { target: { value: 'Looks good' } });

    const other = store.tasks.find((t) => t.projectId === task.projectId && t.id !== task.id)!;
    act(() => requestOpenWorkItem(other.id));
    await waitFor(() => expect(taskPage()!.getAttribute('aria-label')).toContain(other.key ?? other.title));
    expect(commentBox().value).toBe('');
    act(() => requestOpenWorkItem(task.id));
    await waitFor(() => expect(commentBox().value).toBe('Looks good'));

    fireEvent.submit(commentBox().form!);
    await waitFor(() => expect(commentBox().value).toBe(''));
    expect(within(taskPage()!).getByText('Looks good')).toBeTruthy();
    expect([...taskPage()!.querySelectorAll('[role="status"]')].some((el) => el.textContent?.includes('Comment posted'))).toBe(true);
  });

  it('takes focus, leaves the module out of reach, and ‹ returns focus to the row', async () => {
    const { row } = await start();
    fireEvent.click(row());
    expect(pageFlag).toBe(true);
    expect(root().hasAttribute('inert')).toBe(true);
    expect(document.activeElement === backButton()).toBe(true);
    const back = backButton();
    fireEvent.click(back);
    // Still sliding out: a second tap changes nothing.
    fireEvent.click(back);
    expect(taskPage() !== null).toBe(true);
    await waitFor(() => expectAbsent(taskPage()));
    expect(root().hasAttribute('inert')).toBe(false);
    expect(document.activeElement === row()).toBe(true);
    expect(pageFlag).toBe(false);
  });

  it('Esc leaves the page alone while focus is in an editable field, and closes outside editable fields', async () => {
    const { row } = await start();
    fireEvent.click(row());
    commentBox().focus();
    fireEvent.keyDown(commentBox(), { key: 'Escape' });
    await wait(250);
    expect(taskPage()).toBeTruthy();

    fireEvent.click(within(taskPage()!).getByRole('button', { name: 'Edit' }));
    const editor = await within(taskPage()!).findByRole('textbox', { name: 'Description' });
    editor.focus();
    fireEvent.keyDown(editor, { key: 'Escape' });
    await wait(250);
    expect(taskPage()).toBeTruthy();

    backButton().focus();
    fireEvent.keyDown(backButton(), { key: 'Escape' });
    await waitFor(() => expectAbsent(taskPage()));
  });

  it('browser back closes the task, with one history entry however many tasks it led to', async () => {
    const { task, row } = await start();
    const pushed = mock(window.history.pushState.bind(window.history));
    const real = window.history.pushState;
    window.history.pushState = pushed as typeof real;
    try {
      const before = window.history.state;
      fireEvent.click(row());
      await wait(0);
      act(() => store.setSelectedTaskId(store.tasks.find((t) => t.projectId === task.projectId && t.id !== task.id)!.id));
      await wait(0);
      expect(taskPage() !== null).toBe(true);
      expect(pushed).toHaveBeenCalledTimes(1);
      window.history.replaceState(before, '');
      act(() => void window.dispatchEvent(new PopStateEvent('popstate', { state: before })));
      expectAbsent(taskPage());
    } finally {
      window.history.pushState = real;
    }
  });

  it('a task opened while another slides out stays open', async () => {
    const { task, row } = await start();
    fireEvent.click(row());
    fireEvent.click(backButton());
    const next = store.tasks.find((t) => t.projectId === task.projectId && t.id !== task.id)!;
    act(() => store.setSelectedTaskId(next.id));
    await wait(300);
    expect(store.selectedTaskId).toBe(next.id);
  });

  it('keeps the navigation in Triage, which shows no details page', async () => {
    await start();
    const issue = store.tasks.find((t) => t.status === 'triage')!;
    act(() => {
      store.setTaskScope('triage');
      store.setSelectedTaskId(issue.id);
    });
    expectAbsent(taskPage());
    expect(pageFlag).toBe(false);
    expect(root().hasAttribute('inert')).toBe(false);
  });
});
