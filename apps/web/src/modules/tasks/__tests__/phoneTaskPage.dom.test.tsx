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
import { WorkItemInspector } from '../workShell/WorkItemInspector';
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
  const start = async (pick?: (t: Store['tasks'][number]) => boolean) => {
    mount(<TasksModule />);
    const first = await ready();
    const task = pick ? store.tasks.find(pick)! : first;
    act(() => {
      store.setTaskScope('my');
      store.setTasksFilter('all');
    });
    const row = () => [...document.querySelectorAll<HTMLElement>('[data-open-task]')].find((b) => b.textContent === task.title)!;
    await waitFor(() => expect(row() !== undefined).toBe(true));
    return { task, row };
  };
  const unlockedTask = (t: Store['tasks'][number]) =>
    t.assigneeId === store.currentUser.id &&
    Boolean(t.projectId) &&
    t.status === 'todo' &&
    t.workType !== 'Approval' &&
    t.issueType !== 'epic';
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

  it('renders one header bar with back button, project and key, and no close button', async () => {
    const { task, row } = await start();
    const project = store.projects.find((p) => p.id === task.projectId)!;
    fireEvent.click(row());
    const page = taskPage()!;
    const header = backButton().parentElement!;
    expect(within(page).getAllByRole('button', { name: /^Back to / })).toHaveLength(1);
    expectAbsent(within(page).queryByRole('button', { name: 'Close details' }));
    expect(within(header).getByText(project.name).className).toContain('truncate');
    expect(within(header).getByText(task.key!).className).toContain('shrink-0');
    // The inner drawer has no duplicate header bar with the project/key.
    const aside = within(page).getByRole('complementary');
    expect(aside.firstElementChild?.className).toContain('overflow-y-auto');
  });

  it('places Status, Assignee, Priority and Due date once each directly under the title, before Description', async () => {
    const { row } = await start();
    fireEvent.click(row());
    const page = taskPage()!;
    const title = within(page).getByLabelText('Title');
    const descriptionHeading = within(page).getByRole('heading', { name: 'Description' });
    const fields = ['Status', 'Assignee', 'Priority', 'Due date'].map((name) => {
      const matches = page.querySelectorAll(`[aria-label="${name}"]`);
      expect(matches).toHaveLength(1);
      return matches[0]!;
    });
    const precedes = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(precedes(title, fields[0]!)).toBe(true);
    expect(precedes(fields[0]!, fields[1]!)).toBe(true);
    expect(precedes(fields[1]!, fields[2]!)).toBe(true);
    expect(precedes(fields[2]!, fields[3]!)).toBe(true);
    expect(precedes(fields[3]!, descriptionHeading)).toBe(true);
  });

  it('changes status from the top and enforces prerequisite guards', async () => {
    const { task, row } = await start(unlockedTask);
    const prereq = store.tasks.find((t) => t.id !== task.id && t.status === 'todo' && !t.completed && t.issueType !== 'epic' && t.key && t.key !== task.key)!;
    act(() => {
      store.updateTask(task.id, { blockedByKey: prereq.key });
    });
    await waitFor(() => expect(store.tasks.find((t) => t.id === task.id)?.blockedByKey).toBe(prereq.key));
    fireEvent.click(row());
    const page = taskPage()!;
    const status = within(page).getByLabelText('Status') as HTMLSelectElement;
    const descriptionHeading = within(page).getByRole('heading', { name: 'Description' });
    expect(Boolean(status.compareDocumentPosition(descriptionHeading) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    fireEvent.change(status, { target: { value: 'in_progress' } });
    await waitFor(() => expect(within(page).getByRole('alert').textContent).toMatch(/Resolve the prerequisite/i));
    expect(store.tasks.find((t) => t.id === task.id)?.status).toBe('todo');

    act(() => {
      store.updateTask(task.id, { blockedByKey: undefined });
    });
    fireEvent.change(status, { target: { value: 'in_progress' } });
    await waitFor(() => expect(store.tasks.find((t) => t.id === task.id)?.status).toBe('in_progress'));
  });

  it('docks the comment box outside the scroll drawer in the PhoneTaskPage footer and sends comments', async () => {
    const { row } = await start(unlockedTask);
    fireEvent.click(row());
    const page = taskPage()!;
    const aside = within(page).getByRole('complementary');
    const box = commentBox();
    expect(page.contains(box)).toBe(true);
    expect(aside.contains(box)).toBe(false);
    expect(page.lastElementChild?.contains(box)).toBe(true);

    fireEvent.change(box, { target: { value: 'Sent from dock' } });
    fireEvent.submit(box.form!);
    await waitFor(() => expect(commentBox().value).toBe(''));
    expect(within(aside).getByText('Sent from dock')).toBeTruthy();
  });

  it('keeps the step button and its guard reachable near the status row', async () => {
    const { task, row } = await start(unlockedTask);
    const prereq = store.tasks.find((t) => t.id !== task.id && t.status === 'todo' && !t.completed && t.issueType !== 'epic' && t.key && t.key !== task.key)!;
    act(() => {
      store.updateTask(task.id, { blockedByKey: prereq.key });
    });
    await waitFor(() => expect(store.tasks.find((t) => t.id === task.id)?.blockedByKey).toBe(prereq.key));
    fireEvent.click(row());
    const page = taskPage()!;
    const status = within(page).getByLabelText('Status');
    const descriptionHeading = within(page).getByRole('heading', { name: 'Description' });
    const stepButton = within(page).getByRole('button', { name: /^Move to / }) as HTMLButtonElement;
    expect(Boolean(status.compareDocumentPosition(stepButton) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(stepButton.compareDocumentPosition(descriptionHeading) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(stepButton.disabled).toBe(true);
    expect(within(page).getAllByText(/Resolve the prerequisite/i).length).toBeGreaterThan(0);

    act(() => {
      store.updateTask(task.id, { blockedByKey: undefined });
    });
    await waitFor(() => expect(stepButton.disabled).toBe(false));
    fireEvent.click(stepButton);
    await waitFor(() => expect(store.tasks.find((t) => t.id === task.id)?.status).toBe('in_progress'));
  });

  it('shows no dead comment box and disables key fields on a read-only item', async () => {
    const { task, row } = await start(unlockedTask);
    fireEvent.click(row());
    const page = taskPage()!;
    act(() => {
      store.updateProject(task.projectId!, { status: 'archived' });
    });
    await waitFor(() => expect(within(page).getByText('Read-only · Archived project')).toBeTruthy());
    expect(within(page).getByText('Read-only')).toBeTruthy();
    expectAbsent(within(page).queryByLabelText('Comment'));
    expect((within(page).getByLabelText('Status') as HTMLSelectElement).disabled).toBe(true);
    expect((within(page).getByLabelText('Assignee') as HTMLSelectElement).disabled).toBe(true);
    expect((within(page).getByLabelText('Priority') as HTMLSelectElement).disabled).toBe(true);
    expect((within(page).getByLabelText('Due date') as HTMLInputElement).disabled).toBe(true);
  });

  it('gives checklist ticks a 40px tap target on phone', async () => {
    const { task, row } = await start();
    act(() => {
      store.addTaskSubtask(task.id, 'Check phone tap size');
    });
    fireEvent.click(row());
    const page = taskPage()!;
    const tick = within(page).getByRole('checkbox', { name: 'Check phone tap size' });
    const wrapper = tick.closest('label');
    expect(wrapper).toBeTruthy();
    expect(wrapper!.className).toContain('max-md:h-10');
    expect(wrapper!.className).toContain('max-md:w-10');
  });
});

describe('desktop WorkItemInspector drawer stays unchanged', () => {
  it('keeps header close button, properties after Description, inline comment box and footer step button', async () => {
    let mountedStore!: Store;
    const DesktopHarness = () => {
      mountedStore = useAchilles();
      const item = mountedStore.tasks.find((t) => t.assigneeId === mountedStore.currentUser.id && t.projectId && t.status === 'todo');
      if (!item) return null;
      return (
        <WorkItemInspector
          item={item}
          itemId={item.id}
          items={mountedStore.tasks}
          projects={mountedStore.projects}
          teams={{
            focus: null,
            page: null,
            contexts: [],
            setFocus: () => {},
            openPage: () => {},
            closePage: () => {},
            assign: () => null,
            createProduct: () => null,
            createProject: () => null,
            updateContext: () => null,
          } as unknown as Parameters<typeof WorkItemInspector>[0]['teams']}
          inContext={() => false}
          open={() => {}}
          onClose={() => {}}
        />
      );
    };
    mount(<DesktopHarness />);
    await waitFor(() => expect(mountedStore.tasks.length).toBeGreaterThan(0), { timeout: 4000 });
    const aside = await screen.findByRole('complementary');
    expect(within(aside).getByRole('button', { name: 'Close details' })).toBeTruthy();
    const descriptionHeading = within(aside).getByRole('heading', { name: 'Description' });
    const status = within(aside).getByLabelText('Status');
    const commentsHeading = within(aside).getByRole('heading', { name: 'Comments' });
    const comment = within(aside).getByLabelText('Comment');
    const stepButton = within(aside).getByRole('button', { name: /^Move to / });
    const precedes = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(precedes(descriptionHeading, status)).toBe(true);
    expect(precedes(commentsHeading, comment)).toBe(true);
    expect(aside.lastElementChild?.contains(stepButton)).toBe(true);
  });
});
