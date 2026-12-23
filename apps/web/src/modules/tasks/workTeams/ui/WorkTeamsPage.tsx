import React from 'react';
import { useWorkTeams } from '../useWorkTeams';
import type { ContextKey } from '../contract';
import { RosterPage } from './RosterPage';
import { TeamPage } from './TeamPage';

interface WorkTeamsPageProps {
  onCreateWork: (defaults: { teamId?: string; projectId?: string; context?: ContextKey }) => void;
  onOpenWork?: (id: string) => void;
}

/** The team page or context roster chosen in the WorkTeams store; nothing renders when a surface is disabled. */
export const WorkTeamsPage: React.FC<WorkTeamsPageProps> = ({ onCreateWork, onOpenWork }) => {
  const workTeams = useWorkTeams();
  if (!workTeams.enabled || !workTeams.page) return null;
  if (workTeams.page.kind === 'roster') return <RosterPage workTeams={workTeams} />;
  return <TeamPage workTeams={workTeams} onCreateWork={onCreateWork} onOpenWork={onOpenWork} />;
};
