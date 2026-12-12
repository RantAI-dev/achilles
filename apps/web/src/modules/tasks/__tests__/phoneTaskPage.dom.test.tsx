import { describe, expect, it, mock } from 'bun:test';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { TaskDetailPanel } from '../TaskDetailPanel';

const Harness: React.FC<{ phone: boolean; onClose: () => void }> = ({ phone, onClose }) => {
  const { tasks } = useAchilles();
  const task = tasks.find((t) => t.projectId) ?? tasks[0];
  if (!task) return null;
  return (
    <TaskDetailPanel
      task={task}
      onClose={onClose}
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

const mount = (phone: boolean) => {
  const onClose = mock(() => {});
  render(
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <TooltipProvider>
        <Harness phone={phone} onClose={onClose} />
      </TooltipProvider>
    </AchillesProvider>
  );
  return onClose;
};

// Role queries over the seeded workspace are slow, so the page is found by its selector.
const taskPage = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label$="details"]');

describe('task details on a phone', () => {
  it('is a full page with the main properties as chips, and ‹ goes back after sliding out', async () => {
    const onClose = mount(true);
    await waitFor(() => expect(taskPage()).not.toBeNull(), { timeout: 4000 });
    const page = taskPage() as HTMLElement;
    expect(page.parentElement).toBe(document.body);
    for (const name of ['Status', 'Priority', 'Due date', 'Assignee']) {
      expect(within(page).getByLabelText(name).className).toContain('rounded-full');
    }
    // The chips replace those rows in the property list, so each shows once.
    expect(within(page).queryByText('Assignee', { selector: 'dt' })).toBeNull();

    fireEvent.click(within(page).getByRole('button', { name: 'Back to Today' }));
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('stays a side panel on desktop', async () => {
    mount(false);
    await waitFor(() => expect(document.querySelector('aside[aria-label$="details"]')).not.toBeNull(), { timeout: 4000 });
    expect(taskPage()).toBeNull();
  });
});
