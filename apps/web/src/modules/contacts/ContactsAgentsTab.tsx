import React from 'react';
import { Bot, MessageSquare, Settings2 } from 'lucide-react';
import { CHAT_FEATURES } from '../chat/chatFeatures';
import { useAchilles } from '../../store/AchillesContext';
import type { AgentDefinition, AgentVisibility } from '../../types/achilles';
import { AgentAvatar } from '../../components/ui/AgentAvatar';
import { Button } from '../../components/ui/button';
import { canManageAgent, canViewProject, canViewSpace } from '../../lib/permissions';

const AGENT_VISIBILITY_LABEL: Record<AgentVisibility, string> = {
  organization: 'Organization',
  team: 'Team',
  project: 'Project',
  personal: 'Personal',
};

interface ContactsAgentsTabProps {
  agents: AgentDefinition[];
  search: string;
  isGuest: boolean;
  guestCollaboratorIds: Set<string> | null;
}

export const ContactsAgentsTab: React.FC<ContactsAgentsTabProps> = ({
  agents,
  search,
  isGuest,
  guestCollaboratorIds,
}) => {
  const { currentUser, teams, projects, spaces, getUserById, openAgent } =
    useAchilles();

  return (
    <div className="rounded-lg border border-border bg-card overflow-hidden">
      <div className="divide-y divide-border">
        {agents.length === 0 ? (
          <div className="py-12 px-6 text-center space-y-1.5">
            <Bot className="h-7 w-7 mx-auto text-muted-foreground/70" />
            <p className="text-sm font-medium text-foreground">
              {search.trim() ? `No AI agents match “${search}”` : 'No AI agents available'}
            </p>
            <p className="text-xs text-muted-foreground">
              Agents available to {currentUser.name} appear here.
            </p>
          </div>
        ) : (
          agents.map((agent) => {
            const scopeLabel = AGENT_VISIBILITY_LABEL[agent.visibility];
            const canManage = !isGuest && canManageAgent(currentUser, agent, teams);
            const ownerVisible = !isGuest || Boolean(guestCollaboratorIds?.has(agent.ownerId));
            const owner = ownerVisible ? getUserById(agent.ownerId) : null;
            const ownerTeam =
              !isGuest && agent.ownerTeamId
                ? teams.find((t) => t.id === agent.ownerTeamId) ?? null
                : null;
            const scopedProject = agent.projectId
              ? projects.find(
                  (p) =>
                    p.id === agent.projectId &&
                    p.status !== 'archived' &&
                    canViewProject(currentUser, p, teams)
                ) ?? null
              : null;
            const boundSpaces = agent.knowledgeSpaceIds
              .map((sid) => spaces.find((s) => s.id === sid))
              .filter((s): s is NonNullable<typeof s> => Boolean(s))
              .filter((s) => canViewSpace(currentUser, s, teams));
            const boundProjects = agent.knowledgeProjectIds
              .map((pid) => projects.find((p) => p.id === pid))
              .filter((p): p is NonNullable<typeof p> => Boolean(p))
              .filter((p) => p.status !== 'archived' && canViewProject(currentUser, p, teams));
            const totalSources = boundSpaces.length + boundProjects.length;
            const sourcesText =
              totalSources > 0
                ? `${totalSources} ${totalSources === 1 ? 'source' : 'sources'}`
                : agent.visibility === 'personal'
                  ? 'My Drive'
                  : 'Workspace';
            const metaParts = [
              owner ? `Owner: ${owner.name}` : null,
              ownerTeam
                ? ownerTeam.name
                : scopedProject
                  ? `${scopedProject.key} · ${scopedProject.name}`
                  : scopeLabel,
              sourcesText,
              agent.autonomyMode === 'hitl-confirm' ? 'Ask before write' : 'Read-only',
            ].filter((part): part is string => Boolean(part));

            return (
              <div
                key={agent.id}
                className="px-4 py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 hover:bg-muted/35 transition-colors"
              >
                <div className="flex items-start sm:items-center gap-3 min-w-0">
                  <AgentAvatar icon={agent.icon} tone={agent.accentTone} size="md" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="text-sm font-semibold text-foreground truncate">
                        {agent.name}
                      </h3>
                      <span className="text-xs font-mono text-muted-foreground">
                        @{agent.handle}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5 line-clamp-1">
                      {agent.tagline}
                    </p>
                    <p className="text-xs text-muted-foreground mt-1 truncate">
                      {metaParts.join(' · ')}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                  {CHAT_FEATURES.agentDms && (
                    <Button variant="outline" size="sm" onClick={() => {}}>
                      <MessageSquare className="h-3.5 w-3.5" />
                      Message
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => openAgent(agent.id, 'playground')}
                  >
                    Open
                  </Button>
                  {canManage && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => openAgent(agent.id, 'studio')}
                    >
                      <Settings2 className="h-3.5 w-3.5" />
                      Configure
                    </Button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

export const InlineAgentsSearch: React.FC<{ agents: AgentDefinition[] }> = ({ agents }) => {
  const { setContactsTab, openAgent } = useAchilles();

  return (
    <div className="space-y-2.5 pt-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">AI Agents</h2>
          <span className="rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-mono tabular-nums text-muted-foreground">
            {agents.length}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setContactsTab('agents')}
          className="text-xs font-medium text-primary hover:underline cursor-pointer"
        >
          View all
        </button>
      </div>
      <div className="rounded-lg border border-border bg-card divide-y divide-border">
        {agents.map((agent) => (
          <div
            key={agent.id}
            className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-muted/35 transition-colors"
          >
            <div className="flex items-center gap-3 min-w-0">
              <AgentAvatar icon={agent.icon} tone={agent.accentTone} size="sm" />
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-foreground truncate">
                    {agent.name}
                  </span>
                  <span className="text-xs font-mono text-muted-foreground">@{agent.handle}</span>
                  <span className="text-xs text-muted-foreground">
                    · {AGENT_VISIBILITY_LABEL[agent.visibility]}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground truncate mt-0.5">{agent.tagline}</p>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {CHAT_FEATURES.agentDms && (
                <Button variant="outline" size="sm" onClick={() => {}}>
                  <MessageSquare className="h-3.5 w-3.5" />
                  Message
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => openAgent(agent.id, 'playground')}>
                Open
              </Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
