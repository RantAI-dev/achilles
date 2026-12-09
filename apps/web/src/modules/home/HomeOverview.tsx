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

  return (
    <div className="h-full overflow-y-auto">
      <div className="@container/home flex min-h-full flex-col px-6 pb-4 pt-4">
        <div className="flex h-9 items-center gap-2 pt-1">
          <h1 className="min-w-0 flex-1 truncate text-[22px] font-semibold tracking-[-0.02em] text-foreground">
            {getDynamicGreeting()}, {firstName}
          </h1>
          {headerActions}
        </div>

        <p className="mb-5 mt-1.5 flex items-center gap-1.5 text-[13.5px] tabular-nums text-fg-2">
          <span className="truncate">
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

        <div className="mb-4 grid items-start gap-5 @[720px]/home:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)]">
          <div className="grid min-w-0 gap-5">
            <HomeInbox
              approvals={approvals}
              items={inbox}
              getUser={getUserById}
              onOpenApproval={(id) => navigateToEntity('approvals', id)}
              onDecide={decideApproval}
            />
            <HomeFiles
              assets={assets}
              getUser={getUserById}
              onOpen={openWorkspaceAsset}
              onAll={() => setActiveModule('workspace')}
            />
          </div>
          <div className="grid min-w-0 gap-5">
            <HomeDueSoon
              tasks={tasks}
              onToggle={toggleTask}
              onOpen={(id) => navigateToEntity('tasks', id)}
              onAll={() => setActiveModule('tasks')}
            />
            <HomeSchedule
              today={schedule.today}
              next={schedule.next}
              live={liveMeeting ? { title: liveMeeting.title, onJoin: () => navigateToEntity('meetings', liveMeeting.id) } : null}
              onOpen={() => setActiveModule('calendar')}
              onAll={() => setActiveModule('calendar')}
            />
          </div>
        </div>

        {composer}
      </div>
    </div>
  );
};
