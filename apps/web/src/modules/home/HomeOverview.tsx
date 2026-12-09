import React from 'react';
import { X } from 'lucide-react';
import { Tooltip } from '../../components/ui/tooltip';
import { getDynamicGreeting } from '../../lib/schedule';
import { useAchilles } from '../../store/AchillesContext';
import type { ApprovalRequest, TaskItem, TaskProject, WorkspaceAsset } from '../../types/achilles';
import { HomeFiles } from './HomeFiles';
import { HomeInbox } from './HomeInbox';
import { HomeDueSoon, HomeSchedule } from './HomeSide';
import { useHomeInbox } from './useHomeInbox';
import { useHomeSchedule } from './useHomeSchedule';

interface HomeOverviewProps {
  firstName: string;
  approvals: ApprovalRequest[];
  tasks: TaskItem[];
  dueTodayCount: number;
  assets: WorkspaceAsset[];
  scopedProject: TaskProject | null;
  liveMeeting: { id: string; title: string } | null;
  /** The Do not disturb and New buttons, already wired. */
  headerActions: React.ReactNode;
  /** The Copilot composer. Where it goes in this layout is one line, so it is easy to move. */
  composer: React.ReactNode;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const HomeOverview: React.FC<HomeOverviewProps> = ({
  firstName,
  approvals,
  tasks,
  dueTodayCount,
  assets,
  scopedProject,
  liveMeeting,
  headerActions,
  composer,
}) => {
  const { currentUser, getUserById, decideApproval, toggleTask, navigateToEntity, openWorkspaceAsset, setActiveModule, setActiveProjectScope } =
    useAchilles();
  const schedule = useHomeSchedule(currentUser.id);
  const inbox = useHomeInbox();
  const strong = 'font-medium text-foreground';

  // The composer sits below the scroll area, not over it, so no row is ever hidden behind it.
  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="@container/home mx-auto flex min-h-full w-full max-w-[1120px] flex-col px-4 pb-6 pt-6 sm:px-8">
        {/* On a phone the greeting gets its own line and the actions move below it together. */}
        <div className="flex min-h-9 flex-wrap items-center gap-2 pt-1 sm:flex-nowrap">
          <h1 className="min-w-0 flex-1 basis-full truncate text-[22px] sm:basis-auto font-semibold tracking-[-0.02em] text-foreground">
            {getDynamicGreeting()}, {firstName}
          </h1>
          <div className="flex shrink-0 items-center gap-2">{headerActions}</div>
        </div>

        <p className="mb-8 mt-1.5 flex items-center gap-1.5 text-[13.5px] tabular-nums text-fg-2">
          <span className="sm:truncate">
            {schedule.todayLabel} · <b className={strong}>{plural(approvals.length, 'approval')}</b> waiting ·{' '}
            <b className={strong}>{plural(dueTodayCount, 'task')}</b> due today ·{' '}
            {schedule.today.length === 0 ? 'no meetings today' : plural(schedule.today.length, 'meeting')}
          </span>
          {scopedProject && (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-foreground">
              <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: scopedProject.color }} />
              {scopedProject.name}
              <Tooltip content="Show all projects" side="bottom">
                <button
                  type="button"
                  aria-label="Clear project scope"
                  onClick={() => setActiveProjectScope(null)}
                  className="rounded-full p-0.5 text-fg-3 transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              </Tooltip>
            </span>
          )}
        </p>

        <HomeFiles
          assets={assets}
          getUser={getUserById}
          onOpen={openWorkspaceAsset}
          onAll={() => setActiveModule('workspace')}
        />

        <div className="mb-6 mt-9 grid items-start gap-x-12 gap-y-9 @[720px]/home:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
          <HomeInbox
            approvals={approvals}
            items={inbox}
            getUser={getUserById}
            onOpenApproval={(id) => navigateToEntity('approvals', id)}
            onDecide={decideApproval}
          />
          <div className="grid min-w-0 gap-9">
            <HomeSchedule
              today={schedule.today}
              upcoming={schedule.upcoming}
              live={liveMeeting}
              onOpen={() => setActiveModule('calendar')}
              onJoin={(id) => navigateToEntity('meetings', id)}
              onAll={() => setActiveModule('calendar')}
            />
            <HomeDueSoon
              tasks={tasks}
              onToggle={toggleTask}
              onOpen={(id) => navigateToEntity('tasks', id)}
              onAll={() => setActiveModule('tasks')}
            />
          </div>
        </div>
      </div>
      </div>
      <div className="mx-auto w-full max-w-[1120px] shrink-0 px-4 pb-4 sm:px-8">{composer}</div>
    </div>
  );
};
