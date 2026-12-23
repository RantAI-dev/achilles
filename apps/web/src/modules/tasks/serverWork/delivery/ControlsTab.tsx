import type { ServerDeliveryProps } from '../contract';
import { ControlsBudget } from './ControlsBudget';
import { ControlsMilestones } from './ControlsMilestones';
import { ControlsRisks } from './ControlsRisks';
import { ControlsTarget } from './ControlsTarget';
import { FinanceAccess } from './FinanceAccess';

export function ControlsTab({ project, open }: Pick<ServerDeliveryProps, 'project' | 'open'>) {
  return (
    <div className="grid min-w-0 gap-x-6 gap-y-1 px-4 pb-6 md:px-6 lg:grid-cols-2">
      <div className="min-w-0">
        <ControlsMilestones project={project} open={open} />
        <ControlsTarget project={project} open={open} />
        <ControlsBudget project={project} />
        <FinanceAccess project={project} />
      </div>
      <div className="min-w-0">
        <ControlsRisks project={project} />
      </div>
    </div>
  );
}
