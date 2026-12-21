import { describe, expect, it, mock } from 'bun:test';
import { fireEvent, render, screen } from '@testing-library/react';
import { expectAbsent } from '../../../test/expectAbsent';
import { TaskListTable } from '../TaskListTable';
import { TriageEmpty } from '../TaskTriage';
import { countOpenProjectIssues, provenanceColumn, reportedProvenance } from '../taskProvenance';
import type { TaskItem, TaskProject, UserProfile } from '../../../types/achilles';

const task = (id: string, extra: Partial<TaskItem> = {}): TaskItem =>
  ({
    id,
    key: id.toUpperCase(),
    title: `Task ${id}`,
    completed: false,
    status: 'todo',
    dueDate: '',
    bucket: 'upcoming',
    priority: 'medium',
    sourceType: 'manual',
    sourceLabel: '',
    sourceModule: 'tasks',
    assigneeId: 'u2',
    projectId: 'p1',
    ...extra,
  }) as TaskItem;

const users: Record<string, UserProfile> = {
  u1: { id: 'u1', name: 'Alex Morgan', initials: 'AM', avatarColor: 'bg-sky-200' } as unknown as UserProfile,
  u2: { id: 'u2', name: 'Sam Lee', initials: 'SL', avatarColor: 'bg-sky-200' } as unknown as UserProfile,
  u3: { id: 'u3', name: 'Priya Nair', initials: 'PN', avatarColor: 'bg-sky-200' } as unknown as UserProfile,
};
const getUser = (id: string) => users[id] ?? users.u1;
const project = { id: 'p1', name: 'Web', key: 'WEB', color: '#09f', leadId: 'u3' } as unknown as TaskProject;

describe('reported-by-me provenance', () => {
  it('describes every stage', () => {
    expect(reportedProvenance(task('a', { status: 'triage' }), project, getUser)).toBe('Waiting for Priya Nair');
    expect(reportedProvenance(task('a', { status: 'triage' }), undefined, getUser)).toBe('General Triage');
    expect(reportedProvenance(task('a', { status: 'declined', triageDecision: 'duplicate', triagedById: 'u3' }), project, getUser)).toBe('Duplicate by Priya Nair');
    expect(reportedProvenance(task('a', { status: 'declined' }), project, getUser)).toBe('Declined');
    expect(reportedProvenance(task('a', { triagedById: 'u3' }), project, getUser)).toBe('Accepted by Priya Nair → Sam Lee');
    expect(reportedProvenance(task('a'), project, getUser)).toBe('Assigned to Sam Lee');
  });

  it('shows the line on each row of the list', () => {
    render(
      <TaskListTable
        tasks={[task('a', { status: 'triage' }), task('b', { triagedById: 'u3' })]}
        projects={[project]}
        getUser={getUser}
        selectedId={null}
        onOpen={() => {}}
        onToggle={() => {}}
        empty="none"
        showDone={false}
        extraColumns={[provenanceColumn([project], getUser)]}
      />
    );
    expect(screen.getByText('Waiting for Priya Nair')).toBeTruthy();
    expect(screen.getByText('Accepted by Priya Nair → Sam Lee')).toBeTruthy();
  });
});

describe('project header count', () => {
  it('counts open issues only', () => {
    const tasks = [
      task('a'),
      task('b', { completed: true, status: 'done' }),
      task('c', { issueType: 'epic' }),
      task('d', { status: 'triage' }),
      task('e', { status: 'declined' }),
      task('f', { projectId: 'p2' }),
      task('g', { status: 'in_progress' }),
    ];
    expect(countOpenProjectIssues(tasks, 'p1')).toBe(2);
    expect(countOpenProjectIssues(tasks, null)).toBe(0);
  });
});

describe('triage empty state', () => {
  it('offers both ways on inside a project', () => {
    const onShowAll = mock(() => {});
    const onReport = mock(() => {});
    render(<TriageEmpty projectName="Web" onShowAll={onShowAll} onReport={onReport} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show all projects' }));
    fireEvent.click(screen.getByRole('button', { name: /Report issue/ }));
    expect(onShowAll).toHaveBeenCalledTimes(1);
    expect(onReport).toHaveBeenCalledTimes(1);
  });

  it('only offers to report when no project is scoped', () => {
    render(<TriageEmpty onShowAll={() => {}} onReport={() => {}} />);
    expectAbsent(screen.queryByRole('button', { name: 'Show all projects' }));
    expect(screen.getByRole('button', { name: /Report issue/ })).toBeTruthy();
  });
});
