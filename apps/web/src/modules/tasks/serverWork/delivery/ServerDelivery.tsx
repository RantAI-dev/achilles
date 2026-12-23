import type { ServerDeliveryProps } from '../contract';
import { ControlsTab } from './ControlsTab';
import { HandoverTab } from './HandoverTab';
import { OverviewTab } from './OverviewTab';
import { SprintsTab } from './SprintsTab';

export function ServerDelivery({ project, tab, open }: ServerDeliveryProps) {
  switch (tab) {
    case 'controls':
      return <ControlsTab project={project} open={open} />;
    case 'sprints':
      return <SprintsTab project={project} />;
    case 'handover':
      return <HandoverTab project={project} open={open} />;
    case 'overview':
    default:
      return <OverviewTab project={project} open={open} />;
  }
}
