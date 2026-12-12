import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../lib/phone';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { useCallWindowBottomInset } from '../../calls/state/callWindowInset';
import { GrowingText } from '../taskDetailParts';
import { TaskDetailPanel } from '../TaskDetailPanel';
import { useTaskPageOpen } from '../taskPageState';
import { TasksModule } from '../TasksModule';

type Store = ReturnType<typeof useAchilles>;
let store: Store;
let pageFlag = false;
let callInset = 0;
const Probe = () => {
  store = useAchilles();
  pageFlag = useTaskPageOpen();
  callInset = useCallWindowBottomInset();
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

/** The details of the selected task, without the module around them. */
const Details: React.FC<{ phone: boolean }> = ({ phone }) => {
  const { tasks, selectedTaskId } = useAchilles();
  const task = tasks.find((t) => t.id === selectedTaskId);
  if (!task) return null;
  return (
    <TaskDetailPanel
      key={task.id}
      task={task}
      onClose={() => store.setSelectedTaskId(null)}
      onOpenTask={() => {}}
      tasksByKey={new Map()}
      assigneeOptions={[]}
      projectOptions={[]}
      sprints={[]}
      epics={[]}
      phone={phone ? { back: 'Today' } : undefined}
    />
  );
};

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

describe('task details on a phone', () => {
  const openOne = async (phone = true) => {
    mount(<Details phone={phone} />);
    const task = await ready();
    act(() => store.setSelectedTaskId(task.id));
    return task.id;
  };

  it('is a full page with the main properties as chips, under the watermark and the call', async () => {
    await openOne();
    const page = taskPage()!;
    expect(page.parentElement === document.body).toBe(true);
    for (const name of ['Status', 'Priority', 'Due date', 'Assignee']) {
      expect(within(page).getByLabelText(name).className).toContain('rounded-full');
    }
    // The chips replace those rows in the property list, so each shows once.
    expect(within(page).queryByText('Assignee', { selector: 'dt' }) === null).toBe(true);
    expect(page.className).toContain('z-20');
    expect(page.hasAttribute('aria-modal')).toBe(false);
  });

  it('stays a side panel on desktop', async () => {
    await openOne(false);
    expect(document.querySelector('aside[aria-label$="details"]') !== null).toBe(true);
    expect(taskPage() === null).toBe(true);
  });

  it('keeps a typed comment when the page closes, for that task only', async () => {
    const id = await openOne();
    const other = store.tasks.find((t) => t.id !== id)!.id;
    fireEvent.change(commentBox(), { target: { value: 'Half a thought' } });
    act(() => store.setSelectedTaskId(null));
    act(() => store.setSelectedTaskId(other));
    expect(commentBox().value).toBe('');
    act(() => store.setSelectedTaskId(id));
    expect(commentBox().value).toBe('Half a thought');
  });

  it('empties, scrolls the new comment into view and announces it once posted', async () => {
    await openOne();
    const seen = mock(function (this: Element) {});
    const real = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = seen;
    try {
      fireEvent.change(commentBox(), { target: { value: 'Looks good' } });
      fireEvent.submit(commentBox().form!);
      await waitFor(() => expect(seen).toHaveBeenCalled());
      expect((seen.mock.contexts[0] as Element).textContent).toContain('Looks good');
    } finally {
      Element.prototype.scrollIntoView = real;
    }
    expect(commentBox().value).toBe('');
    expect(taskPage()!.querySelector('[role="status"]')?.textContent).toContain('Comment posted');
  });

  it('caps its height and reports it to the toasts and the call window', async () => {
    const rect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = () => ({ top: window.innerHeight - 120, height: 120, width: 390 }) as DOMRect;
    try {
      await openOne();
      expect(commentBox().className).toContain('max-h-');
      expect(commentBox().className).toContain('overflow-y-auto');
      expect(document.documentElement.style.getPropertyValue('--composer-height')).toBe('120px');
      expect(callInset).toBe(128);
      act(() => store.setSelectedTaskId(null));
      expect(document.documentElement.style.getPropertyValue('--composer-height')).toBe('');
      expect(callInset).toBe(0);
    } finally {
      Element.prototype.getBoundingClientRect = rect;
    }
  });
});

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
    await waitFor(() => expect(taskPage() === null).toBe(true));
    expect(root().hasAttribute('inert')).toBe(false);
    expect(document.activeElement === row()).toBe(true);
    expect(pageFlag).toBe(false);
  });

  it('Esc goes back, also from the comment box', async () => {
    const { row } = await start();
    fireEvent.click(row());
    commentBox().focus();
    fireEvent.keyDown(commentBox(), { key: 'Escape' });
    await waitFor(() => expect(taskPage() === null).toBe(true));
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
      expect(taskPage() === null).toBe(true);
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
    expect(taskPage() === null).toBe(true);
    expect(pageFlag).toBe(false);
    expect(root().hasAttribute('inert')).toBe(false);
  });
});
