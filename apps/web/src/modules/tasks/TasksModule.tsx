import { ServerWork } from './serverWork/ServerWork';
import React from 'react';
import { Lock } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { WorkShell, type WorkShellProps } from './workShell';

const WorkDisabled: React.FC = () => (
  <div className="flex h-full flex-1 flex-col items-center justify-center gap-3 bg-background px-6 text-center">
    <span className="grid h-10 w-10 place-items-center rounded-full bg-muted text-fg-3" aria-hidden="true">
      <Lock className="h-4 w-4" />
    </span>
    <h1 className="text-base font-semibold text-foreground">Work</h1>
    <p className="max-w-sm text-sm text-fg-2">
      Work isn’t available in this workspace. Nothing was loaded from the server.
    </p>
  </div>
);

/** Module `tasks` keeps its id and `/tasks` route; the visible surface is Work v7 in the demo door. */
export const TasksModule: React.FC<WorkShellProps> = (props) => {
  const access = useAccess();
  if (access.route('tasks') === 'api') return <ServerWork />;
  if (!access.canAccess('tasks')) return <WorkDisabled />;
  return <WorkShell {...props} />;
};

export default TasksModule;
