import React from 'react';
import { Bot, SearchX, Settings2 } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { AgentDefinition } from '../../types/achilles';
import { AgentAvatar } from '../../components/ui/AgentAvatar';
import { Tooltip } from '../../components/ui/tooltip';
import { canManageAgent } from '../../lib/permissions';
import { cn } from '../../lib/cn';
import { LIST_ROW, ListEmpty, ListHeader, ListShell } from './PeopleList';

const AGENT_GRID = 'grid items-center gap-4 grid-cols-[minmax(0,1fr)_2rem] @2xl/list:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_2rem]';

const AgentRow: React.FC<{ agent: AgentDefinition; canManage: boolean }> = ({ agent, canManage }) => {
  const { openAgent } = useAchilles();
  return (
    <div role="listitem" className={cn(LIST_ROW, AGENT_GRID, 'hover:bg-hover focus-within:bg-hover')}>
      <button
        type="button"
        onClick={() => openAgent(agent.id, 'playground')}
        className="flex min-w-0 items-center gap-3 text-left cursor-pointer focus-visible:outline-none after:absolute after:inset-0 max-md:after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring/40"
      >
        <AgentAvatar icon={agent.icon} tone={agent.accentTone} size="md" />
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium text-foreground max-md:text-[15px]">{agent.name}</span>
          <span className="hidden truncate text-[13px] text-fg-2 @2xl/list:block">@{agent.handle}</span>
          <span className="line-clamp-2 text-[13px] leading-[1.4] text-fg-2 @2xl/list:hidden">{agent.tagline}</span>
        </span>
      </button>
      <span className="hidden text-[13px] leading-[1.4] text-fg-2 @2xl/list:line-clamp-2">{agent.tagline}</span>
      <span className="flex h-8 items-center justify-end">
        {canManage && (
          <Tooltip content="Configure" side="top">
            <button
              type="button"
              aria-label={`Configure ${agent.name}`}
              onClick={() => openAgent(agent.id, 'studio')}
              className="relative z-10 grid h-8 w-8 place-items-center rounded-full text-muted-foreground opacity-0 max-md:opacity-100 transition-[opacity,background-color] duration-150 hover:bg-background hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <Settings2 className="h-4 w-4" />
            </button>
          </Tooltip>
        )}
      </span>
    </div>
  );
};

interface ContactsAgentsTabProps {
  agents: AgentDefinition[];
  search: string;
  isGuest: boolean;
}

/** The agents you can talk to, in the same rows as people: click to open one, the gear to configure it. */
export const ContactsAgentsTab: React.FC<ContactsAgentsTabProps> = ({ agents, search, isGuest }) => {
  const { currentUser, teams } = useAchilles();
  if (agents.length === 0) {
    return <ListEmpty icon={search.trim() ? SearchX : Bot}>{search.trim() ? `No AI agents match “${search}”.` : 'No AI agents are shared with you yet.'}</ListEmpty>;
  }
  return (
    <ListShell
      label="AI agents"
      header={
        <ListHeader className={AGENT_GRID}>
          <span>Agent</span>
          <span className="hidden @2xl/list:block">What it does</span>
        </ListHeader>
      }
    >
      {agents.map((agent) => (
        <AgentRow key={agent.id} agent={agent} canManage={!isGuest && canManageAgent(currentUser, agent, teams)} />
      ))}
    </ListShell>
  );
};

/** Agents that match a people search, listed under the people so one search finds both. */
export const InlineAgentsSearch: React.FC<{ agents: AgentDefinition[] }> = ({ agents }) => {
  const { currentUser, teams } = useAchilles();
  return (
    <div className="@container/list px-4 pb-10">
      <h2 className="mb-1 px-2 text-[13px] font-medium text-foreground">AI agents</h2>
      <div role="list" aria-label="Matching AI agents">
        {agents.map((agent) => (
          <AgentRow key={agent.id} agent={agent} canManage={canManageAgent(currentUser, agent, teams)} />
        ))}
      </div>
    </div>
  );
};
