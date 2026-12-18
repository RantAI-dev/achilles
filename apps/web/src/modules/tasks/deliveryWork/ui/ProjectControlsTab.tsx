import React from 'react';
import type { ProjectTabProps } from './context';
import { ControlsBaseline } from './ControlsBaseline';
import { ControlsBudget } from './ControlsBudget';
import { ControlsOwnership } from './ControlsOwnership';
import { ControlsRisk } from './ControlsRisk';
import { ControlsCloseout } from './ControlsCloseout';

export const ProjectControlsTab: React.FC<ProjectTabProps> = (tab) => (
  <div className="grid gap-x-6 md:grid-cols-2">
    <div className="min-w-0">
      <ControlsBaseline {...tab} />
      <ControlsOwnership {...tab} />
      <ControlsBudget {...tab} />
      <ControlsCloseout {...tab} />
    </div>
    <div className="min-w-0">
      <ControlsRisk {...tab} />
    </div>
  </div>
);
