import React from 'react';
import type { WorkSurface } from '../workSurface';
import type { ContextKey } from '../workTeams/contract';
import { CalendarHub } from './CalendarHub';
import { DashboardHub } from './DashboardHub';
import { DocsHub } from './DocsHub';

export interface WorkHubProps extends WorkSurface {
  kind: 'docs' | 'calendar' | 'dashboard';
  context: ContextKey;
}

/** The connected Work surfaces for one product or project context. */
export const WorkHub: React.FC<WorkHubProps> = (props) => {
  if (props.kind === 'docs') return <DocsHub {...props} />;
  if (props.kind === 'calendar') return <CalendarHub {...props} />;
  return <DashboardHub {...props} />;
};
