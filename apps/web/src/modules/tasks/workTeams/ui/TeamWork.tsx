import React, { useMemo } from 'react';
import type { DataGroup } from '../../../../components/ui/data-table';
import { computeTimelineWindow } from '../../../../lib/taskDates';
import { useAchilles } from '../../../../store/AchillesContext';
import type { TaskItem, TaskProject, UserProfile } from '../../../../types/achilles';
import { groupTasks, PhoneTaskList } from '../../PhoneTaskList';
import { TaskBoard } from '../../TaskBoard';
import { TaskListTable } from '../../TaskListTable';
import { TaskTimeline } from '../../TaskTimeline';
import { WorkMonthCalendar } from '../../WorkMonthCalendar';
import { useWorkPrefs } from '../../registryWork/useWorkPrefs';
import { phoneGrouping } from '../../workShell/PhoneViewChips';
import type { WorkView } from '../../workShell/myWorkViews';

const isDone = (task: TaskItem) => task.completed || task.status === 'done';

export interface TeamWorkProps {
  teamName: string;
  /** The team's work, already narrowed to the view's project and the search. */
  tasks: TaskItem[];
  view: WorkView;
  projects: TaskProject[];
  /** The team's members, for sections by assignee. */
  people: UserProfile[];
  isPhone: boolean;
  onOpen: (id: string) => void;
  empty: React.ReactNode;
}

/** A team's work in the open view: the same table, board, list, calendar and timeline as My work. */
export const TeamWork: React.FC<TeamWorkProps> = ({ teamName, tasks, view, projects, people, isPhone, onOpen, empty }) => {
  const { customTypes } = useWorkPrefs().state;
  const { tasks: allTasks, selectedTaskId, toggleTask, updateTask, getUserById } = useAchilles();

  // Sections of the table; work already done folds into Completed at the end.
  const groups = useMemo<DataGroup<TaskItem>[]>(() => {
    const sections: DataGroup<TaskItem>[] = groupTasks(tasks.filter((t) => !isDone(t)), view.group, projects, people).map((g) => ({
      key: g.id,
      label: g.label,
      rows: g.tasks,
    }));
    const done = tasks.filter(isDone);
    if (done.length > 0) sections.push({ key: '__done__', label: 'Completed', rows: done, folded: true });
    return sections;
  }, [tasks, view.group, projects, people]);

  const epicsById = useMemo(() => new Map(allTasks.filter((t) => t.issueType === 'epic').map((t) => [t.id, t])), [allTasks]);

  if (isPhone) {
    return (
      <PhoneTaskList tasks={tasks} projects={projects} people={people} grouping={phoneGrouping(view)} onOpen={onOpen} onUpdate={updateTask} empty={empty} />
    );
  }
  if (view.type === 'list') {
    return (
      <div className="mx-auto max-w-3xl pt-2">
        <PhoneTaskList tasks={tasks} projects={projects} people={people} grouping={view.group} onOpen={onOpen} onUpdate={updateTask} empty={empty} />
      </div>
    );
  }
  if (view.type === 'calendar') {
    return <WorkMonthCalendar tasks={tasks} selectedId={selectedTaskId} onOpen={onOpen} dateField={view.dateField} label={`${teamName} calendar`} />;
  }
  if (view.type === 'timeline') {
    const dated = tasks.filter((t) => t.startDate || t.dueDate);
    return (
      <div className="isolate flex h-full min-h-0 flex-col pt-2">
        <TaskTimeline
          groups={[]}
          unlinked={[]}
          sections={groupTasks(dated, 'project', projects).map((g) => ({ key: g.id, label: g.label, tasks: g.tasks }))}
          window={computeTimelineWindow(dated.map((t) => ({ startDate: t.startDate, endDate: t.dueDate })))}
          selectedId={selectedTaskId}
          onOpen={onOpen}
          emptyText="No work with dates in this view."
          fit
        />
      </div>
    );
  }
  if (view.type === 'board') {
    return (
      <div className="pt-4">
        <TaskBoard
          tasks={tasks}
          getUser={getUserById}
          epicsById={epicsById}
          selectedId={selectedTaskId}
          onOpen={onOpen}
          onMove={(id, status) => updateTask(id, { status })}
          backlogInTodo
        />
      </div>
    );
  }
  return (
    <TaskListTable
      customTypes={customTypes}
      ariaLabel={`${teamName} work`}
      omitColumns={['type', 'points', ...(view.group === 'assignee' ? ['assignee'] : [])]}
      tasks={tasks}
      groups={groups}
      projects={projects}
      getUser={getUserById}
      selectedId={selectedTaskId}
      onOpen={onOpen}
      onToggle={toggleTask}
      empty={empty}
    />
  );
};
