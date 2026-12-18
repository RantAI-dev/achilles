import React from 'react';
import { Layers, MessageSquarePlus, Network } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import type { ContactsTab } from '../../store/types';
import type { Team } from '../../types/achilles';
import { AddExternalContact } from './AddExternalContact';
import { TeamMenu } from './TeamMenu';

interface ContactsHeaderActionsProps {
  isPhone: boolean;
  tab: ContactsTab;
  chartOpen: boolean;
  showDepartments: boolean;
  departmentsCount: number;
  setChartOpen: (open: boolean) => void;
  team: Team | null;
  onManageTeam: (teamId: string) => void;
  workTeamsEnabled: boolean;
  onOpenTeamContexts: (teamId: string) => void;
  peopleTab: boolean;
  isGuest: boolean;
  canChat: boolean;
  startGroupChat: () => void;
}

/** The actions beside the people list search, shared by the phone and desktop headers. */
export const ContactsHeaderActions: React.FC<ContactsHeaderActionsProps> = ({
  isPhone,
  tab,
  chartOpen,
  showDepartments,
  departmentsCount,
  setChartOpen,
  team,
  onManageTeam,
  workTeamsEnabled,
  onOpenTeamContexts,
  peopleTab,
  isGuest,
  canChat,
  startGroupChat,
}) => (
  <>
    {tab === 'org' && showDepartments && (departmentsCount > 0 || chartOpen) && (
      <Tooltip content={chartOpen ? 'Show the list' : 'Org chart'} side="bottom">
        <button
          type="button"
          aria-label="Org chart"
          aria-pressed={chartOpen}
          onClick={() => setChartOpen(!chartOpen)}
          className={cn(
            'grid h-8 w-8 place-items-center rounded-md transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
            chartOpen ? 'bg-brand-soft text-brand-text' : 'text-muted-foreground hover:bg-hover hover:text-foreground'
          )}
        >
          <Network className="h-4 w-4" />
        </button>
      </Tooltip>
    )}
    {team && <TeamMenu team={team} onManage={() => onManageTeam(team.id)} />}
    {team && workTeamsEnabled && (
      isPhone ? (
        <Tooltip content="Team contexts" side="bottom">
          <button
            type="button"
            aria-label="Team contexts"
            onClick={() => onOpenTeamContexts(team.id)}
            className="grid h-8 w-8 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <Layers className="h-4 w-4" aria-hidden="true" />
          </button>
        </Tooltip>
      ) : (
        <Button variant="outline" size="sm" onClick={() => onOpenTeamContexts(team.id)}>
          <Layers className="h-3.5 w-3.5" aria-hidden="true" />
          Team contexts
        </Button>
      )
    )}
    {peopleTab && !isGuest && canChat && (
      isPhone ? (
        <Tooltip content="New group chat" side="bottom">
          <Button variant="default" size="icon" aria-label="New group chat" onClick={startGroupChat}>
            <MessageSquarePlus className="h-4 w-4" />
          </Button>
        </Tooltip>
      ) : (
        <Button variant="default" size="md" onClick={startGroupChat}>
          <MessageSquarePlus className="h-4 w-4" />
          New group chat
        </Button>
      )
    )}
    {tab === 'external' && <AddExternalContact />}
  </>
);

export const contactsSearchLabel = (teamsDirectory: boolean, tab: ContactsTab): string =>
  teamsDirectory ? 'Search teams' : tab === 'agents' ? 'Search AI agents' : tab === 'external' ? 'Search external contacts' : 'Search people';
