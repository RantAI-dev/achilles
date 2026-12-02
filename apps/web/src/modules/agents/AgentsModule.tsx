import React, { useEffect, useMemo, useRef, useState } from 'react';
import NumberFlow from '@number-flow/react';
import { Drawer } from 'vaul';
import {
  Activity,
  ArrowUp,
  Bot,
  Check,
  LayoutGrid,
  List,
  Lock,
  MessageSquare,
  Pause,
  Play,
  Plus,
  Settings2,
  Trash2,
  X,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type {
  AgentAccentTone,
  AgentAuditEntry,
  AgentAuditOutcome,
  AgentAuditSurface,
  AgentAutonomyMode,
  AgentDefinition,
  AgentIconId,
  AgentStatus,
  AgentToolId,
  AgentVisibility,
} from '../../types/achilles';
import {
  canManageAgent,
  canViewAgent,
  canViewAsset,
  canViewProject,
  canViewSpace,
  getAllowedAgentVisibilities,
  isOrgAdmin,
  isTeamLead,
} from '../../lib/permissions';
import { AgentAvatar } from '../../components/ui/AgentAvatar';
import { Button } from '../../components/ui/button';
import { SearchInput } from '../../components/ui/SearchInput';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { Select, type SelectOption } from '../../components/ui/select';
import { Switch } from '../../components/ui/switch';
import { Tooltip } from '../../components/ui/tooltip';
import { CopilotMessageList } from '../../components/overlays/CopilotMessageList';
import { cn } from '../../lib/cn';

const VISIBILITY_LABELS: Record<AgentVisibility, string> = {
  organization: 'Organization',
  team: 'Team',
  project: 'Project',
  personal: 'Personal',
};

const VISIBILITY_FILTER_OPTIONS: SelectOption<'all' | AgentVisibility>[] = [
  { value: 'all', label: 'All Scopes' },
  { value: 'organization', label: 'Organization' },
  { value: 'team', label: 'Team' },
  { value: 'project', label: 'Project' },
  { value: 'personal', label: 'Personal' },
];

const OUTCOME_FILTER_OPTIONS: SelectOption<'all' | AgentAuditOutcome>[] = [
  { value: 'all', label: 'All Statuses' },
  { value: 'allowed', label: 'Allowed' },
  { value: 'filtered', label: 'Filtered' },
  { value: 'blocked', label: 'Blocked' },
];

const OUTCOME_META: Record<
  AgentAuditOutcome,
  { label: string; dotClass: string; textClass: string }
> = {
  allowed: {
    label: 'Allowed',
    dotClass: 'bg-emerald-500',
    textClass: 'text-foreground',
  },
  filtered: {
    label: 'Filtered',
    dotClass: 'bg-amber-500',
    textClass: 'text-amber-700 dark:text-amber-300',
  },
  blocked: {
    label: 'Blocked',
    dotClass: 'bg-rose-500',
    textClass: 'text-rose-700 dark:text-rose-300',
  },
};

const SURFACE_LABEL: Record<AgentAuditSurface, string> = {
  'agents-playground': 'Chat',
  home: 'Home',
  'chat-dm': 'Direct Message',
  'chat-group': 'Group Channel',
};

const ICON_OPTIONS: SelectOption<AgentIconId>[] = [
  { value: 'bot', label: 'Assistant' },
  { value: 'book-open', label: 'Policy & Docs' },
  { value: 'clipboard-list', label: 'Operations' },
  { value: 'bug', label: 'Engineering' },
  { value: 'receipt', label: 'Finance' },
  { value: 'pen-line', label: 'Writing' },
  { value: 'compass', label: 'Project Pilot' },
];

const TONE_OPTIONS: { value: AgentAccentTone; label: string; swatch: string }[] = [
  { value: 'blue', label: 'Blue', swatch: 'bg-blue-500/80' },
  { value: 'emerald', label: 'Emerald', swatch: 'bg-emerald-500/80' },
  { value: 'teal', label: 'Teal', swatch: 'bg-teal-500/80' },
  { value: 'amber', label: 'Amber', swatch: 'bg-amber-500/80' },
  { value: 'sky', label: 'Sky', swatch: 'bg-sky-500/80' },
  { value: 'rose', label: 'Rose', swatch: 'bg-rose-500/80' },
  { value: 'slate', label: 'Neutral', swatch: 'bg-slate-500/80' },
];

const ALL_TOOLS: { id: AgentToolId; label: string; hint: string }[] = [
  { id: 'search_workspace', label: 'Search Workspace', hint: 'Docs, wikis, and Drive' },
  { id: 'search_tasks', label: 'Search Tasks', hint: 'Issues, sprints, and blockers' },
  { id: 'search_meetings', label: 'Search Meetings', hint: 'Notes and action items' },
  { id: 'search_approvals', label: 'Search Approvals', hint: 'Purchase and access requests' },
  { id: 'query_base', label: 'Query Base', hint: 'Structured tables and records' },
  { id: 'create_task', label: 'Create Task', hint: 'Drafts and creates tasks' },
  { id: 'draft_email', label: 'Draft Email', hint: 'Composes email drafts' },
  { id: 'summarize_thread', label: 'Summarize Thread', hint: 'Channel and DM recaps' },
];

const hoverActionBtnClass =
  'h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer';

export const AgentsModule: React.FC = () => {
  const {
    agents,
    assets,
    activeAgentId,
    activeAgentsView,
    activeAgentDetailTab,
    setActiveAgentDetailTab,
    agentAuditLogs,
    agentPlaygroundMessages,
    setAgentDialogOpen,
    openAgent,
    openAgentsDirectory,
    updateAgent,
    deleteAgent,
    toggleAgentStatus,
    openOrCreateAgentDm,
    invokeAgentPrompt,
    confirmPlaygroundAgentAction,
    dismissPlaygroundAgentAction,
    navigateToEntity,
    currentUser,
    teams,
    spaces,
    projects,
    getUserById,
  } = useAchilles();

  const [searchQuery, setSearchQuery] = useState('');
  const [visibilityFilter, setVisibilityFilter] = useState<'all' | AgentVisibility>('all');
  const [directoryLayout, setDirectoryLayout] = useState<'grid' | 'list'>('grid');
  const [auditSearch, setAuditSearch] = useState('');
  const [auditOutcomeFilter, setAuditOutcomeFilter] = useState<'all' | AgentAuditOutcome>('all');
  const [selectedAuditEntry, setSelectedAuditEntry] = useState<AgentAuditEntry | null>(null);
  const [playgroundInput, setPlaygroundInput] = useState('');
  const [newStarterPrompt, setNewStarterPrompt] = useState('');

  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  const isGuest = currentUser.orgRole === 'guest';
  const allowedVisibilities = useMemo(
    () => getAllowedAgentVisibilities(currentUser, teams),
    [currentUser, teams]
  );

  const viewableAgents = useMemo(
    () => agents.filter((a) => canViewAgent(currentUser, a, teams, projects)),
    [agents, currentUser, teams, projects]
  );

  const activeAgent = useMemo(
    () =>
      activeAgentId
        ? viewableAgents.find((a) => a.id === activeAgentId) ?? null
        : null,
    [activeAgentId, viewableAgents]
  );

  const viewableSpaces = useMemo(
    () => spaces.filter((s) => canViewSpace(currentUser, s, teams)),
    [spaces, currentUser, teams]
  );

  const viewableProjects = useMemo(
    () =>
      projects.filter(
        (p) => p.status !== 'archived' && canViewProject(currentUser, p, teams)
      ),
    [projects, currentUser, teams]
  );

  const eligibleTeams = useMemo(
    () =>
      isOrgAdmin(currentUser)
        ? teams
        : teams.filter((t) => isTeamLead(currentUser.id, t)),
    [currentUser, teams]
  );

  // Studio edit form state
  const [editName, setEditName] = useState('');
  const [editHandle, setEditHandle] = useState('');
  const [editTagline, setEditTagline] = useState('');
  const [editIcon, setEditIcon] = useState<AgentIconId>('bot');
  const [editTone, setEditTone] = useState<AgentAccentTone>('blue');
  const [editInstructions, setEditInstructions] = useState('');
  const [editVisibility, setEditVisibility] = useState<AgentVisibility>('organization');
  const [editStatus, setEditStatus] = useState<AgentStatus>('published');
  const [editTeamId, setEditTeamId] = useState('');
  const [editProjectId, setEditProjectId] = useState('');
  const [editAutonomy, setEditAutonomy] = useState<AgentAutonomyMode>('read-only');
  const [editAllowGuests, setEditAllowGuests] = useState(false);
  const [editSpaces, setEditSpaces] = useState<string[]>([]);
  const [editProjects, setEditProjects] = useState<string[]>([]);
  const [editTools, setEditTools] = useState<AgentToolId[]>([]);
  const [editStarterPrompts, setEditStarterPrompts] = useState<string[]>([]);
  const loadedStudioKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!activeAgent) {
      loadedStudioKeyRef.current = null;
      return;
    }
    const studioKey = `${activeAgent.id}:${currentUser.id}`;
    if (loadedStudioKeyRef.current !== studioKey) {
      loadedStudioKeyRef.current = studioKey;
      setEditName(activeAgent.name);
      setEditHandle(activeAgent.handle);
      setEditTagline(activeAgent.tagline);
      setEditIcon(activeAgent.icon);
      setEditTone(activeAgent.accentTone);
      setEditInstructions(activeAgent.instructions);
      setEditVisibility(activeAgent.visibility);
      setEditStatus(activeAgent.status);
      setEditTeamId(activeAgent.ownerTeamId ?? eligibleTeams[0]?.id ?? '');
      setEditProjectId(activeAgent.projectId ?? viewableProjects[0]?.id ?? '');
      setEditAutonomy(activeAgent.autonomyMode);
      setEditAllowGuests(activeAgent.allowExternalGuests);
      setEditSpaces(activeAgent.knowledgeSpaceIds);
      setEditProjects(activeAgent.knowledgeProjectIds);
      setEditTools(activeAgent.allowedTools);
      setEditStarterPrompts(activeAgent.starterPrompts);
      setNewStarterPrompt('');
    } else {
      setEditStatus(activeAgent.status);
    }
  }, [activeAgent, currentUser.id, eligibleTeams, viewableProjects]);

  const playgroundKey = activeAgent ? `${currentUser.id}:${activeAgent.id}` : '';
  const playgroundMessages = useMemo(
    () => (playgroundKey ? agentPlaygroundMessages[playgroundKey] ?? [] : []),
    [playgroundKey, agentPlaygroundMessages]
  );

  useEffect(() => {
    if (playgroundMessages.length > 0) {
      const reducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      scrollEndRef.current?.scrollIntoView({
        behavior: reducedMotion ? 'auto' : 'smooth',
        block: 'end',
      });
    }
  }, [playgroundMessages.length]);

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 52), 148)}px`;
  }, [playgroundInput, activeAgent?.id, activeAgentDetailTab]);

  const filteredAgents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return viewableAgents.filter((a) => {
      if (activeAgentsView === 'my-agents' && a.visibility !== 'personal') return false;
      if (activeAgentsView === 'team-org' && a.visibility === 'personal') return false;
      if (
        activeAgentsView === 'directory' &&
        visibilityFilter !== 'all' &&
        a.visibility !== visibilityFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        a.handle.toLowerCase().includes(q) ||
        a.tagline.toLowerCase().includes(q)
      );
    });
  }, [viewableAgents, activeAgentsView, visibilityFilter, searchQuery]);

  const visibleAuditLogs = useMemo(() => {
    if (isGuest) return [];
    const admin = isOrgAdmin(currentUser);
    return agentAuditLogs.filter((entry) => {
      const ag = agents.find((a) => a.id === entry.agentId);
      if (activeAgent && entry.agentId !== activeAgent.id) return false;

      const visibility = ag?.visibility ?? entry.agentVisibility;
      const ownerId = ag?.ownerId ?? entry.agentOwnerId;
      const ownerTeamId = ag?.ownerTeamId ?? entry.agentOwnerTeamId;

      if (visibility === 'personal') {
        return ownerId === currentUser.id || entry.invokedByUserId === currentUser.id;
      }
      if (entry.invokedByUserId === currentUser.id) return true;
      if (!ag && !entry.agentVisibility) return false;
      if (admin) return true;
      if (ownerId && ownerId === currentUser.id) return true;
      if (visibility === 'team' && ownerTeamId) {
        const team = teams.find((t) => t.id === ownerTeamId);
        if (team && isTeamLead(currentUser.id, team)) return true;
      }
      return false;
    });
  }, [isGuest, currentUser, agentAuditLogs, agents, activeAgent, teams]);

  const filteredAuditLogs = useMemo(() => {
    const q = auditSearch.trim().toLowerCase();
    return visibleAuditLogs.filter((entry) => {
      if (auditOutcomeFilter !== 'all' && entry.outcome !== auditOutcomeFilter) {
        return false;
      }
      if (!q) return true;
      const actorName = getUserById(entry.invokedByUserId).name.toLowerCase();
      return (
        entry.agentName.toLowerCase().includes(q) ||
        actorName.includes(q) ||
        entry.prompt.toLowerCase().includes(q) ||
        entry.reason.toLowerCase().includes(q)
      );
    });
  }, [visibleAuditLogs, auditOutcomeFilter, auditSearch, getUserById]);

  const getAgentScopeSummary = (agent: AgentDefinition) => {
    const boundSpaces = agent.knowledgeSpaceIds
      .map((sid) => spaces.find((s) => s.id === sid))
      .filter((s): s is NonNullable<typeof s> => Boolean(s))
      .filter((s) => canViewSpace(currentUser, s, teams));
    const boundProjs = agent.knowledgeProjectIds
      .map((pid) => projects.find((p) => p.id === pid))
      .filter((p): p is NonNullable<typeof p> => Boolean(p))
      .filter((p) => p.status !== 'archived' && canViewProject(currentUser, p, teams));

    const sourceNames = [
      ...boundSpaces.map((s) => s.name),
      ...boundProjs.map((p) => p.name),
    ];
    const totalSources = sourceNames.length;
    const sourcesLabel =
      totalSources > 0
        ? `${totalSources} ${totalSources === 1 ? 'source' : 'sources'}`
        : agent.visibility === 'personal'
          ? 'My Drive'
          : 'Workspace';

    const sourcePreview =
      sourceNames.length > 0
        ? sourceNames.length <= 2
          ? sourceNames.join(', ')
          : `${sourceNames.slice(0, 2).join(', ')} +${sourceNames.length - 2}`
        : agent.visibility === 'personal'
          ? 'My Drive'
          : 'Authorized Workspace';

    const modeLabel =
      agent.autonomyMode === 'hitl-confirm' ? 'Ask before write' : 'Read-only';

    return {
      scopeLabel: VISIBILITY_LABELS[agent.visibility],
      sourcesLabel,
      sourcePreview,
      modeLabel,
    };
  };

  const handlePlaygroundSubmit = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!activeAgent || activeAgent.status !== 'published' || !playgroundInput.trim()) return;
    invokeAgentPrompt({
      agentId: activeAgent.id,
      prompt: playgroundInput.trim(),
      surface: 'agents-playground',
    });
    setPlaygroundInput('');
    requestAnimationFrame(() => {
      composerRef.current?.focus();
    });
  };

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handlePlaygroundSubmit();
    }
  };

  const resolveAssetLabel = (assetId: string) => {
    const asset = assets.find((a) => a.id === assetId);
    if (!asset) return { title: assetId, accessible: false };
    const accessible = canViewAsset(currentUser, asset, spaces, teams);
    return {
      title: accessible ? asset.title : 'Restricted source',
      accessible,
    };
  };

  const renderAuditTable = (entries: AgentAuditEntry[]) => (
    <div className="rounded-lg border border-border bg-card overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-border bg-muted/35 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              <th className="py-2.5 pl-4 pr-3 font-medium">Time</th>
              <th className="py-2.5 px-3 font-medium">Agent</th>
              <th className="py-2.5 px-3 font-medium">User</th>
              <th className="py-2.5 px-3 font-medium hidden sm:table-cell">Channel</th>
              <th className="py-2.5 px-3 font-medium">Status</th>
              <th className="py-2.5 pl-3 pr-4 font-medium">Details</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/70 text-xs">
            {entries.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-12 text-center text-sm text-muted-foreground">
                  No activity matches the current filter.
                </td>
              </tr>
            ) : (
              entries.map((entry) => {
                const actor = getUserById(entry.invokedByUserId);
                const meta = OUTCOME_META[entry.outcome];
                return (
                  <tr
                    key={entry.id}
                    onClick={() => setSelectedAuditEntry(entry)}
                    className="group hover:bg-muted/35 transition-colors duration-150 cursor-pointer"
                  >
                    <td className="py-3 pl-4 pr-3 tabular-nums font-mono text-[11px] text-muted-foreground whitespace-nowrap">
                      {entry.timestamp}
                    </td>
                    <td className="py-3 px-3 font-medium text-foreground whitespace-nowrap">
                      {entry.agentName}
                    </td>
                    <td className="py-3 px-3 text-muted-foreground whitespace-nowrap">
                      {actor.name}
                    </td>
                    <td className="py-3 px-3 text-muted-foreground whitespace-nowrap hidden sm:table-cell">
                      {SURFACE_LABEL[entry.surface]}
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      <span
                        className={cn(
                          'inline-flex items-center gap-1.5 text-xs font-medium',
                          meta.textClass
                        )}
                      >
                        <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', meta.dotClass)} />
                        <span>{meta.label}</span>
                      </span>
                    </td>
                    <td className="py-3 pl-3 pr-4 max-w-md">
                      <div className="font-medium text-foreground truncate">{entry.prompt}</div>
                      <div className="text-[11px] text-muted-foreground truncate mt-0.5 tabular-nums">
                        {entry.retrievedAssetIds.length}{' '}
                        {entry.retrievedAssetIds.length === 1 ? 'source' : 'sources'}
                        {entry.blockedAssetIds.length > 0 &&
                          ` · ${entry.blockedAssetIds.length} filtered`}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );

  const renderAuditDrawer = () => (
    <Drawer.Root
      direction="right"
      open={Boolean(selectedAuditEntry)}
      onOpenChange={(open) => {
        if (!open) setSelectedAuditEntry(null);
      }}
    >
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-40 bg-black/40 backdrop-blur-[1.5px]" />
        <Drawer.Content className="fixed inset-y-0 right-0 z-50 w-full max-w-md border-l border-border bg-card text-foreground shadow-xl flex flex-col outline-none">
          {selectedAuditEntry && (() => {
            const actor = getUserById(selectedAuditEntry.invokedByUserId);
            const meta = OUTCOME_META[selectedAuditEntry.outcome];
            return (
              <>
                <div className="h-14 px-5 border-b border-border flex items-center justify-between gap-3 shrink-0">
                  <div className="min-w-0">
                    <Drawer.Title className="text-sm font-semibold text-foreground truncate">
                      {selectedAuditEntry.agentName}
                    </Drawer.Title>
                    <Drawer.Description className="text-xs text-muted-foreground font-mono tabular-nums">
                      {selectedAuditEntry.timestamp} · {SURFACE_LABEL[selectedAuditEntry.surface]}
                    </Drawer.Description>
                  </div>
                  <Drawer.Close asChild>
                    <Button variant="ghost" size="iconSm" aria-label="Close activity details">
                      <X className="h-4 w-4" />
                    </Button>
                  </Drawer.Close>
                </div>

                <div className="flex-1 overflow-y-auto p-5 pb-20 space-y-5 text-sm">
                  <div className="flex items-center justify-between gap-3 pb-4 border-b border-border">
                    <div>
                      <p className="text-[11px] uppercase tracking-wider text-muted-foreground font-medium">
                        Requested by
                      </p>
                      <p className="text-sm font-medium text-foreground mt-0.5">{actor.name}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-[11px] uppercase tracking-wider text-muted-foreground font-medium">
                        Status
                      </p>
                      <span
                        className={cn(
                          'inline-flex items-center gap-1.5 text-xs font-medium mt-0.5',
                          meta.textClass
                        )}
                      >
                        <span className={cn('h-1.5 w-1.5 rounded-full', meta.dotClass)} />
                        <span>{meta.label}</span>
                      </span>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <p className="text-[11px] uppercase tracking-wider text-muted-foreground font-medium">
                      Prompt
                    </p>
                    <div className="rounded-lg border border-border bg-muted/30 px-3.5 py-2.5 text-sm text-foreground leading-relaxed">
                      {selectedAuditEntry.prompt}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <p className="text-[11px] uppercase tracking-wider text-muted-foreground font-medium">
                      Access Summary
                    </p>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      {selectedAuditEntry.reason}
                    </p>
                  </div>

                  <div className="space-y-2">
                    <p className="text-[11px] uppercase tracking-wider text-muted-foreground font-medium">
                      Sources Used ({selectedAuditEntry.retrievedAssetIds.length})
                    </p>
                    {selectedAuditEntry.retrievedAssetIds.length === 0 ? (
                      <p className="text-xs text-muted-foreground">No sources retrieved.</p>
                    ) : (
                      <div className="space-y-1.5">
                        {selectedAuditEntry.retrievedAssetIds.map((id) => {
                          const info = resolveAssetLabel(id);
                          return (
                            <div
                              key={id}
                              className="flex items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs"
                            >
                              <span className="truncate font-medium text-foreground">
                                {info.title}
                              </span>
                              {info.accessible && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedAuditEntry(null);
                                    navigateToEntity('workspace', id);
                                  }}
                                  className="text-xs font-medium text-primary hover:underline shrink-0 cursor-pointer"
                                >
                                  Open
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {selectedAuditEntry.blockedAssetIds.length > 0 && (
                    <div className="space-y-2">
                      <p className="text-[11px] uppercase tracking-wider text-muted-foreground font-medium">
                        Withheld Sources ({selectedAuditEntry.blockedAssetIds.length})
                      </p>
                      <div className="space-y-1.5">
                        {selectedAuditEntry.blockedAssetIds.map((id) => (
                          <div
                            key={id}
                            className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                          >
                            <span className="inline-flex items-center gap-1.5">
                              <Lock className="h-3 w-3 shrink-0" />
                              <span>Restricted file ({id})</span>
                            </span>
                            <span>Excluded</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </>
            );
          })()}
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );

  // ── 1. AGENT DETAIL VIEW ──
  if (activeAgent) {
    const canManage = canManageAgent(currentUser, activeAgent, teams);
    const { sourcePreview, modeLabel } = getAgentScopeSummary(activeAgent);

    const detailTabs = [
      { value: 'playground' as const, label: 'Chat' },
      { value: 'studio' as const, label: 'Configure' },
      ...(!isGuest
        ? [
            {
              value: 'audit' as const,
              label: 'Activity',
              count: visibleAuditLogs.length > 0 ? visibleAuditLogs.length : undefined,
            },
          ]
        : []),
    ];

    const visibilityEditOptions: SelectOption<AgentVisibility>[] = Array.from(
      new Set([activeAgent.visibility, ...allowedVisibilities])
    ).map((v) => ({
      value: v,
      label: VISIBILITY_LABELS[v],
    }));

    const allowedTeamChoices = eligibleTeams.slice();
    if (
      activeAgent.ownerTeamId &&
      !allowedTeamChoices.some((t) => t.id === activeAgent.ownerTeamId)
    ) {
      const currentTeam = teams.find((t) => t.id === activeAgent.ownerTeamId);
      if (currentTeam) allowedTeamChoices.unshift(currentTeam);
    }
    const teamEditOptions: SelectOption<string>[] = allowedTeamChoices.map((t) => ({
      value: t.id,
      label: `${t.name} (@${t.handle})`,
    }));

    const projectEditOptions: SelectOption<string>[] = viewableProjects.map((p) => ({
      value: p.id,
      label: `${p.key} · ${p.name}`,
    }));

    const handleSaveStudio = (e: React.FormEvent) => {
      e.preventDefault();
      updateAgent(activeAgent.id, {
        name: editName.trim() || activeAgent.name,
        handle: editHandle.trim() || activeAgent.handle,
        tagline: editTagline.trim() || activeAgent.tagline,
        icon: editIcon,
        accentTone: editTone,
        instructions: editInstructions.trim() || activeAgent.instructions,
        visibility: editVisibility,
        status: editStatus,
        ownerTeamId: editVisibility === 'team' ? editTeamId || undefined : undefined,
        projectId: editVisibility === 'project' ? editProjectId || undefined : undefined,
        autonomyMode: editAutonomy,
        allowExternalGuests: editVisibility === 'project' ? editAllowGuests : false,
        knowledgeSpaceIds: editSpaces,
        knowledgeProjectIds: editProjects,
        allowedTools: editTools.length > 0 ? editTools : ['search_workspace'],
        starterPrompts: editStarterPrompts
          .map((p) => p.trim())
          .filter((p) => p.length > 0),
      });
    };

    const handleAddStarterPrompt = () => {
      const trimmed = newStarterPrompt.trim();
      if (!trimmed) return;
      setEditStarterPrompts((prev) => [...prev, trimmed]);
      setNewStarterPrompt('');
    };

    return (
      <div className="h-full flex flex-col bg-background overflow-hidden">
        {/* Canonical Single-Row Detail Header (no redundant back button; TopBar handles Back + Breadcrumbs) */}
        <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <AgentAvatar
              icon={activeAgent.icon}
              tone={activeAgent.accentTone}
              size="sm"
            />
            <h1 className="text-sm font-semibold tracking-[-0.01em] text-foreground truncate">
              {activeAgent.name}
            </h1>
            <span className="hidden sm:inline text-xs font-mono text-muted-foreground truncate">
              @{activeAgent.handle}
            </span>
            {activeAgent.status !== 'published' && (
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-300 capitalize shrink-0">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0" />
                <span>{activeAgent.status}</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <SegmentedControl
              value={activeAgentDetailTab}
              onValueChange={(v) => setActiveAgentDetailTab(v)}
              options={detailTabs}
              size="sm"
              ariaLabel="Agent sections"
            />
            {activeAgent.status === 'published' && (
              <Tooltip content="Open direct message in Chat" side="bottom">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => openOrCreateAgentDm(activeAgent.id)}
                  className="h-8 text-xs"
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  <span>DM</span>
                </Button>
              </Tooltip>
            )}
            {canManage && (
              <Tooltip
                content={
                  activeAgent.status === 'published'
                    ? 'Pause this agent across Chat and Home'
                    : 'Publish this agent for authorized users'
                }
                side="bottom"
              >
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => toggleAgentStatus(activeAgent.id)}
                  className="h-8 text-xs"
                >
                  {activeAgent.status === 'published' ? (
                    <>
                      <Pause className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>Pause</span>
                    </>
                  ) : (
                    <>
                      <Play className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>Publish</span>
                    </>
                  )}
                </Button>
              </Tooltip>
            )}
          </div>
        </header>

        {/* Tab Body */}
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          {activeAgentDetailTab === 'playground' && (
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
              <div className="flex-1 min-h-0 overflow-y-auto px-6 py-6">
                <div className="max-w-3xl mx-auto min-h-full flex flex-col">
                  {playgroundMessages.length === 0 ? (
                    <div className="my-auto py-8 text-center space-y-6">
                      <div className="space-y-3">
                        <div className="flex justify-center">
                          <AgentAvatar
                            icon={activeAgent.icon}
                            tone={activeAgent.accentTone}
                            size="lg"
                          />
                        </div>
                        <div className="space-y-1.5 max-w-md mx-auto">
                          <h2 className="text-base font-semibold tracking-[-0.02em] text-foreground">
                            {activeAgent.name}
                          </h2>
                          <p className="text-sm text-muted-foreground leading-relaxed">
                            {activeAgent.description || activeAgent.tagline}
                          </p>
                        </div>
                        <div className="inline-flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
                          <Tooltip
                            content="Responses only read files and spaces your account is permitted to view"
                            side="bottom"
                          >
                            <span className="inline-flex items-center cursor-default">
                              <Lock className="h-3 w-3 text-muted-foreground/80" />
                            </span>
                          </Tooltip>
                          <span>
                            Grounded in {sourcePreview} · {modeLabel}
                          </span>
                        </div>
                      </div>

                      {activeAgent.starterPrompts.length > 0 && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-w-2xl mx-auto text-left">
                          {activeAgent.starterPrompts.map((prompt) => (
                            <button
                              key={prompt}
                              type="button"
                              disabled={activeAgent.status !== 'published'}
                              onClick={() =>
                                invokeAgentPrompt({
                                  agentId: activeAgent.id,
                                  prompt,
                                  surface: 'agents-playground',
                                })
                              }
                              className="rounded-xl border border-border/80 bg-card px-3.5 py-2.5 text-xs font-medium text-foreground hover:bg-muted/40 hover:border-foreground/20 transition-[background-color,border-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] disabled:opacity-50 disabled:pointer-events-none cursor-pointer"
                            >
                              {prompt}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  ) : (
                    <CopilotMessageList
                      messages={playgroundMessages}
                      agents={agents}
                      onConfirmAction={(msgId) =>
                        confirmPlaygroundAgentAction(activeAgent.id, msgId)
                      }
                      onDismissAction={(msgId) =>
                        dismissPlaygroundAgentAction(activeAgent.id, msgId)
                      }
                      onNavigate={navigateToEntity}
                      variant="inline"
                      scrollEndRef={scrollEndRef}
                    />
                  )}
                </div>
              </div>

              {/* Grounded Bottom Composer */}
              <div className="px-6 pb-5 pt-2 shrink-0 bg-background">
                <div className="max-w-3xl mx-auto space-y-2">
                  {activeAgent.status !== 'published' && (
                    <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-500/25 bg-amber-500/[0.08] px-3.5 py-2 text-xs text-amber-800 dark:text-amber-300">
                      <span>
                        This agent is currently <strong className="capitalize">{activeAgent.status}</strong>. Publish it to start a conversation.
                      </span>
                      {canManage && (
                        <button
                          type="button"
                          onClick={() => toggleAgentStatus(activeAgent.id)}
                          className="font-medium underline underline-offset-2 shrink-0 cursor-pointer"
                        >
                          Publish
                        </button>
                      )}
                    </div>
                  )}

                  <form
                    onSubmit={handlePlaygroundSubmit}
                    className="rounded-xl border border-border bg-card shadow-xs focus-within:border-foreground/30 transition-[border-color] duration-150"
                  >
                    <textarea
                      ref={composerRef}
                      rows={2}
                      value={playgroundInput}
                      disabled={activeAgent.status !== 'published'}
                      onChange={(e) => setPlaygroundInput(e.target.value)}
                      onKeyDown={handleComposerKeyDown}
                      placeholder={`Ask ${activeAgent.name} anything...`}
                      className="w-full resize-none bg-transparent px-4 pt-3 pb-1.5 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-50"
                    />
                    <div className="px-3 pb-2.5 pt-1 flex items-center justify-between gap-2">
                      <div className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground min-w-0 truncate">
                        <Tooltip
                          content="Responses only read files and spaces your account is permitted to view"
                          side="top"
                        >
                          <span className="inline-flex items-center shrink-0 cursor-default">
                            <Lock className="h-3 w-3 text-muted-foreground/75" />
                          </span>
                        </Tooltip>
                        <span className="truncate">
                          Grounded in {sourcePreview} · {modeLabel}
                        </span>
                      </div>

                      <Tooltip content="Send" shortcut="↵" side="top">
                        <button
                          type="submit"
                          disabled={
                            activeAgent.status !== 'published' || !playgroundInput.trim()
                          }
                          aria-label="Send message"
                          className="size-8 rounded-lg bg-primary text-primary-foreground inline-flex items-center justify-center transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] disabled:opacity-40 disabled:pointer-events-none cursor-pointer shrink-0"
                        >
                          <ArrowUp className="h-4 w-4" />
                        </button>
                      </Tooltip>
                    </div>
                  </form>
                </div>
              </div>
            </div>
          )}

          {activeAgentDetailTab === 'studio' && (
            <div className="flex-1 overflow-y-auto px-6 py-8 pb-24">
              <div className="max-w-4xl mx-auto">
                {!canManage && (
                  <div className="mb-6 flex items-center gap-2.5 rounded-lg border border-border bg-muted/35 px-3.5 py-2.5 text-xs text-muted-foreground">
                    <Lock className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      Read-only settings. Only the owner, team lead, or an administrator can edit this agent.
                    </span>
                  </div>
                )}

                <form onSubmit={handleSaveStudio} className="divide-y divide-border">
                  {/* Section 1: Identity */}
                  <section className="pb-8 grid grid-cols-1 md:grid-cols-[220px_minmax(0,1fr)] gap-6 items-start">
                    <div className="space-y-1">
                      <h2 className="text-sm font-semibold text-foreground">Identity</h2>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        Name, mention handle, and appearance across Directory, Home, and Chat.
                      </p>
                    </div>

                    <div className="space-y-4">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div>
                          <label className="block text-xs font-medium text-foreground mb-1.5">
                            Name
                          </label>
                          <input
                            type="text"
                            disabled={!canManage}
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                            className="w-full h-9 rounded-md border border-border bg-background px-3 text-sm text-foreground disabled:opacity-70 focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 transition-[border-color,box-shadow] duration-150"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-foreground mb-1.5">
                            Handle
                          </label>
                          <div className="relative">
                            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-mono text-muted-foreground">
                              @
                            </span>
                            <input
                              type="text"
                              disabled={!canManage}
                              value={editHandle}
                              onChange={(e) =>
                                setEditHandle(
                                  e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '')
                                )
                              }
                              className="w-full h-9 rounded-md border border-border bg-background pl-7 pr-3 text-sm font-mono text-foreground disabled:opacity-70 focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 transition-[border-color,box-shadow] duration-150"
                            />
                          </div>
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-foreground mb-1.5">
                          Short Description
                        </label>
                        <input
                          type="text"
                          disabled={!canManage}
                          value={editTagline}
                          onChange={(e) => setEditTagline(e.target.value)}
                          className="w-full h-9 rounded-md border border-border bg-background px-3 text-sm text-foreground disabled:opacity-70 focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 transition-[border-color,box-shadow] duration-150"
                        />
                      </div>

                      <div className="flex flex-wrap items-end gap-4">
                        <div className="pb-0.5">
                          <AgentAvatar icon={editIcon} tone={editTone} size="md" />
                        </div>
                        <div className="flex-1 min-w-[160px]">
                          <label className="block text-xs font-medium text-foreground mb-1.5">
                            Icon
                          </label>
                          <Select
                            value={editIcon}
                            onValueChange={setEditIcon}
                            options={ICON_OPTIONS}
                            disabled={!canManage}
                            aria-label="Agent icon"
                            className="w-full"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-foreground mb-1.5">
                            Tone
                          </label>
                          <div className="flex items-center gap-1.5 h-9 px-2.5 rounded-md border border-border bg-background">
                            {TONE_OPTIONS.map((t) => (
                              <button
                                key={t.value}
                                type="button"
                                disabled={!canManage}
                                onClick={() => setEditTone(t.value)}
                                title={t.label}
                                aria-label={t.label}
                                className={cn(
                                  'h-4 w-4 rounded-full flex items-center justify-center transition-transform duration-150 cursor-pointer active:scale-[0.94] disabled:pointer-events-none',
                                  t.swatch,
                                  editTone === t.value
                                    ? 'ring-2 ring-offset-2 ring-offset-background ring-foreground/80'
                                    : 'opacity-70 hover:opacity-100'
                                )}
                              >
                                {editTone === t.value && (
                                  <Check className="h-2.5 w-2.5 text-white" />
                                )}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    </div>
                  </section>

                  {/* Section 2: Access & Visibility */}
                  <section className="py-8 grid grid-cols-1 md:grid-cols-[220px_minmax(0,1fr)] gap-6 items-start">
                    <div className="space-y-1">
                      <h2 className="text-sm font-semibold text-foreground">Access & Visibility</h2>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        Choose who can discover and message this agent.
                      </p>
                    </div>

                    <div className="space-y-4">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div>
                          <label className="block text-xs font-medium text-foreground mb-1.5">
                            Scope
                          </label>
                          <Select
                            value={editVisibility}
                            onValueChange={setEditVisibility}
                            options={visibilityEditOptions}
                            disabled={!canManage}
                            aria-label="Scope"
                            className="w-full"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-foreground mb-1.5">
                            Status
                          </label>
                          <SegmentedControl
                            value={editStatus}
                            disabled={!canManage}
                            onValueChange={(v) => {
                              if (canManage) setEditStatus(v);
                            }}
                            fullWidth
                            size="md"
                            ariaLabel="Agent status"
                            options={[
                              { value: 'published', label: 'Published' },
                              { value: 'paused', label: 'Paused' },
                              { value: 'draft', label: 'Draft' },
                            ]}
                          />
                        </div>
                      </div>

                      {editVisibility === 'team' && (
                        <div>
                          <label className="block text-xs font-medium text-foreground mb-1.5">
                            Owning Team
                          </label>
                          <Select
                            value={editTeamId}
                            onValueChange={setEditTeamId}
                            options={teamEditOptions}
                            disabled={!canManage}
                            aria-label="Owning team"
                            className="w-full"
                          />
                        </div>
                      )}

                      {editVisibility === 'project' && (
                        <div className="space-y-4">
                          <div>
                            <label className="block text-xs font-medium text-foreground mb-1.5">
                              Project
                            </label>
                            <Select
                              value={editProjectId}
                              onValueChange={setEditProjectId}
                              options={projectEditOptions}
                              disabled={!canManage}
                              aria-label="Project"
                              className="w-full"
                            />
                          </div>
                          <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-card px-3.5 py-2.5">
                            <div>
                              <div className="text-xs font-medium text-foreground">
                                External Guests
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                Allow project guests in external channels to mention this agent.
                              </div>
                            </div>
                            <Switch
                              checked={editAllowGuests}
                              disabled={!canManage}
                              onCheckedChange={setEditAllowGuests}
                              aria-label="External guests"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  </section>

                  {/* Section 3: Instructions */}
                  <section className="py-8 grid grid-cols-1 md:grid-cols-[220px_minmax(0,1fr)] gap-6 items-start">
                    <div className="space-y-1">
                      <h2 className="text-sm font-semibold text-foreground">Instructions</h2>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        Guidance for tone, citation style, and starter prompts.
                      </p>
                    </div>

                    <div className="space-y-4">
                      <div>
                        <label className="block text-xs font-medium text-foreground mb-1.5">
                          System Instructions
                        </label>
                        <textarea
                          rows={5}
                          disabled={!canManage}
                          value={editInstructions}
                          onChange={(e) => setEditInstructions(e.target.value)}
                          className="w-full rounded-md border border-border bg-background px-3 py-2.5 text-xs font-mono leading-relaxed text-foreground disabled:opacity-70 focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 transition-[border-color,box-shadow] duration-150"
                        />
                      </div>

                      <div className="space-y-2">
                        <label className="block text-xs font-medium text-foreground">
                          Starter Prompts
                        </label>
                        <div className="space-y-1.5">
                          {editStarterPrompts.map((prompt, idx) => (
                            <div key={idx} className="flex items-center gap-2">
                              <input
                                type="text"
                                disabled={!canManage}
                                value={prompt}
                                onChange={(e) => {
                                  const next = [...editStarterPrompts];
                                  next[idx] = e.target.value;
                                  setEditStarterPrompts(next);
                                }}
                                className="flex-1 h-8 rounded-md border border-border bg-background px-3 text-xs text-foreground disabled:opacity-70 focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 transition-[border-color,box-shadow] duration-150"
                              />
                              {canManage && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="iconSm"
                                  aria-label="Remove starter prompt"
                                  onClick={() =>
                                    setEditStarterPrompts((prev) =>
                                      prev.filter((_, i) => i !== idx)
                                    )
                                  }
                                >
                                  <X className="h-3.5 w-3.5" />
                                </Button>
                              )}
                            </div>
                          ))}
                          {canManage && (
                            <div className="flex items-center gap-2 pt-0.5">
                              <input
                                type="text"
                                value={newStarterPrompt}
                                onChange={(e) => setNewStarterPrompt(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    handleAddStarterPrompt();
                                  }
                                }}
                                placeholder="Add a starter prompt..."
                                className="flex-1 h-8 rounded-md border border-border bg-background px-3 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 transition-[border-color,box-shadow] duration-150"
                              />
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={handleAddStarterPrompt}
                                disabled={!newStarterPrompt.trim()}
                              >
                                <Plus className="h-3.5 w-3.5" />
                                <span>Add</span>
                              </Button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </section>

                  {/* Section 4: Knowledge & Capabilities */}
                  <section className="py-8 grid grid-cols-1 md:grid-cols-[220px_minmax(0,1fr)] gap-6 items-start">
                    <div className="space-y-1">
                      <h2 className="text-sm font-semibold text-foreground">
                        Knowledge & Capabilities
                      </h2>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        Spaces, projects, and tools this agent can reference within user permissions.
                      </p>
                    </div>

                    <div className="space-y-5">
                      <div>
                        <label className="block text-xs font-medium text-foreground mb-2">
                          Spaces
                        </label>
                        <div className="rounded-lg border border-border bg-card divide-y divide-border">
                          {viewableSpaces.map((sp) => {
                            const checked = editSpaces.includes(sp.id);
                            return (
                              <div
                                key={sp.id}
                                className="px-3.5 py-2.5 flex items-center justify-between gap-3"
                              >
                                <div className="min-w-0">
                                  <div className="text-xs font-medium text-foreground truncate">
                                    {sp.name}
                                  </div>
                                  <div className="text-[11px] text-muted-foreground capitalize">
                                    {sp.visibility}
                                  </div>
                                </div>
                                <Switch
                                  checked={checked}
                                  disabled={!canManage}
                                  aria-label={`Toggle ${sp.name}`}
                                  onCheckedChange={(next) =>
                                    setEditSpaces((prev) =>
                                      next
                                        ? prev.includes(sp.id)
                                          ? prev
                                          : [...prev, sp.id]
                                        : prev.filter((id) => id !== sp.id)
                                    )
                                  }
                                />
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      {viewableProjects.length > 0 && (
                        <div>
                          <label className="block text-xs font-medium text-foreground mb-2">
                            Projects
                          </label>
                          <div className="flex flex-wrap gap-1.5">
                            {viewableProjects.map((proj) => {
                              const checked = editProjects.includes(proj.id);
                              return (
                                <button
                                  key={proj.id}
                                  type="button"
                                  disabled={!canManage}
                                  onClick={() =>
                                    setEditProjects((prev) =>
                                      prev.includes(proj.id)
                                        ? prev.filter((id) => id !== proj.id)
                                        : [...prev, proj.id]
                                    )
                                  }
                                  className={cn(
                                    'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] disabled:opacity-65 cursor-pointer',
                                    checked
                                      ? 'border-foreground/30 bg-muted text-foreground'
                                      : 'border-border bg-background text-muted-foreground hover:text-foreground'
                                  )}
                                >
                                  {checked && <Check className="h-3 w-3 text-primary" />}
                                  <span>{proj.name}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      <div>
                        <label className="block text-xs font-medium text-foreground mb-2">
                          Capabilities
                        </label>
                        <div className="rounded-lg border border-border bg-card divide-y divide-border">
                          {ALL_TOOLS.map((tool) => {
                            const checked = editTools.includes(tool.id);
                            return (
                              <div
                                key={tool.id}
                                className="px-3.5 py-2.5 flex items-center justify-between gap-3"
                              >
                                <div className="min-w-0">
                                  <div className="text-xs font-medium text-foreground">
                                    {tool.label}
                                  </div>
                                  <div className="text-[11px] text-muted-foreground">
                                    {tool.hint}
                                  </div>
                                </div>
                                <Switch
                                  checked={checked}
                                  disabled={!canManage}
                                  aria-label={`Toggle ${tool.label}`}
                                  onCheckedChange={(next) =>
                                    setEditTools((prev) =>
                                      next
                                        ? prev.includes(tool.id)
                                          ? prev
                                          : [...prev, tool.id]
                                        : prev.filter((id) => id !== tool.id)
                                    )
                                  }
                                />
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-foreground mb-1.5">
                          Action Approval
                        </label>
                        <SegmentedControl
                          value={editAutonomy}
                          disabled={!canManage}
                          onValueChange={(v) => {
                            if (canManage) setEditAutonomy(v);
                          }}
                          fullWidth
                          size="md"
                          ariaLabel="Action approval mode"
                          options={[
                            { value: 'read-only', label: 'Read-only' },
                            { value: 'hitl-confirm', label: 'Ask before write' },
                          ]}
                        />
                      </div>
                    </div>
                  </section>

                  {canManage && (
                    <div className="pt-6 flex items-center justify-between gap-3">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => deleteAgent(activeAgent.id)}
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>Delete Agent</span>
                      </Button>
                      <Button type="submit" size="md">
                        Save Changes
                      </Button>
                    </div>
                  )}
                </form>
              </div>
            </div>
          )}

          {activeAgentDetailTab === 'audit' && !isGuest && (
            <div className="flex-1 overflow-y-auto px-6 py-6 pb-24">
              <div className="max-w-5xl mx-auto space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-foreground">Activity</h2>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      Activity and source access history
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <SearchInput
                      size="sm"
                      value={auditSearch}
                      onChange={setAuditSearch}
                      placeholder="Filter activity..."
                      className="w-44 sm:w-52"
                    />
                    <Select
                      size="sm"
                      value={auditOutcomeFilter}
                      onValueChange={setAuditOutcomeFilter}
                      options={OUTCOME_FILTER_OPTIONS}
                      aria-label="Filter by status"
                      className="w-32"
                    />
                  </div>
                </div>
                {renderAuditTable(filteredAuditLogs)}
              </div>
            </div>
          )}
        </div>

        {renderAuditDrawer()}
      </div>
    );
  }

  // ── 2. GLOBAL ACTIVITY VIEW ──
  if (activeAgentsView === 'audit' && !isGuest) {
    return (
      <div className="h-full flex flex-col bg-muted/20 overflow-hidden">
        <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
              Activity
            </h1>
            <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
              <NumberFlow value={filteredAuditLogs.length} />
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <SearchInput
              value={auditSearch}
              onChange={setAuditSearch}
              placeholder="Search activity..."
              className="w-48 sm:w-56"
            />
            <Select
              value={auditOutcomeFilter}
              onValueChange={setAuditOutcomeFilter}
              options={OUTCOME_FILTER_OPTIONS}
              aria-label="Filter by status"
              className="w-36"
            />
            {allowedVisibilities.length > 0 && (
              <Button
                variant="default"
                size="md"
                onClick={() => setAgentDialogOpen(true)}
                className="shrink-0"
              >
                <Plus className="h-4 w-4" />
                <span>New Agent</span>
              </Button>
            )}
          </div>
        </header>

        <div className="flex-1 overflow-y-auto px-6 py-6 pb-24">
          <div className="max-w-6xl mx-auto">{renderAuditTable(filteredAuditLogs)}</div>
        </div>

        {renderAuditDrawer()}
      </div>
    );
  }

  // ── 3. AGENTS DIRECTORY VIEW ──
  const viewTitle =
    activeAgentsView === 'my-agents'
      ? 'Personal'
      : activeAgentsView === 'team-org'
        ? 'Team & Org'
        : 'Agents';

  return (
    <div className="h-full flex flex-col bg-muted/20 overflow-hidden">
      {/* Canonical h-14 Header */}
      <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
            {viewTitle}
          </h1>
          <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
            <NumberFlow value={filteredAgents.length} />
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <SearchInput
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="Search agents..."
            className="w-44 sm:w-56"
          />

          {activeAgentsView === 'directory' && (
            <Select
              value={visibilityFilter}
              onValueChange={setVisibilityFilter}
              options={VISIBILITY_FILTER_OPTIONS}
              aria-label="Filter by scope"
              className="w-36 hidden sm:inline-flex"
            />
          )}

          <SegmentedControl<'grid' | 'list'>
            size="md"
            iconOnly
            value={directoryLayout}
            onValueChange={setDirectoryLayout}
            ariaLabel="Layout view"
            options={[
              { value: 'grid', label: 'Grid view', icon: <LayoutGrid className="h-4 w-4" /> },
              { value: 'list', label: 'List view', icon: <List className="h-4 w-4" /> },
            ]}
          />

          {!isGuest && (
            <Tooltip content="Activity log" side="bottom">
              <Button
                variant="outline"
                size="icon"
                aria-label="Activity log"
                onClick={() => openAgentsDirectory('audit')}
              >
                <Activity className="h-4 w-4 text-muted-foreground" />
              </Button>
            </Tooltip>
          )}

          {allowedVisibilities.length > 0 && (
            <Button
              variant="default"
              size="md"
              onClick={() => setAgentDialogOpen(true)}
              className="shrink-0"
            >
              <Plus className="h-4 w-4" />
              <span>New Agent</span>
            </Button>
          )}
        </div>
      </header>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-6 py-6 pb-24">
        <div className="max-w-6xl mx-auto">
          {filteredAgents.length === 0 ? (
            <div className="rounded-lg border border-border bg-card py-14 px-6 text-center space-y-2.5">
              <Bot className="h-7 w-7 mx-auto text-muted-foreground/70" />
              <p className="text-sm font-medium text-foreground">
                No agents match this filter
              </p>
              <p className="text-xs text-muted-foreground">
                Try clearing your search or switching scope filters.
              </p>
              {(searchQuery.trim() || visibilityFilter !== 'all') && (
                <div className="pt-1">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSearchQuery('');
                      setVisibilityFilter('all');
                    }}
                  >
                    Clear filters
                  </Button>
                </div>
              )}
            </div>
          ) : directoryLayout === 'list' ? (
            <div className="rounded-lg border border-border bg-card overflow-hidden">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-muted/35 border-b border-border text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    <th className="py-2.5 pl-4 pr-3 font-medium">Agent</th>
                    <th className="py-2.5 px-3 font-medium hidden md:table-cell">Scope & Sources</th>
                    <th className="py-2.5 px-3 font-medium hidden sm:table-cell">Mode</th>
                    <th className="py-2.5 px-3 font-medium text-right w-24">Runs</th>
                    <th className="py-2.5 pl-3 pr-4 font-medium text-right w-24">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/70">
                  {filteredAgents.map((agent: AgentDefinition) => {
                    const canManage = canManageAgent(currentUser, agent, teams);
                    const { scopeLabel, sourcesLabel, modeLabel } = getAgentScopeSummary(agent);

                    return (
                      <tr
                        key={agent.id}
                        onClick={() => openAgent(agent.id, 'playground')}
                        className="group hover:bg-muted/35 transition-colors duration-150 cursor-pointer"
                      >
                        <td className="py-3 pl-4 pr-3">
                          <div className="flex items-center gap-3 min-w-0">
                            <AgentAvatar
                              icon={agent.icon}
                              tone={agent.accentTone}
                              size="sm"
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="text-sm font-medium text-foreground truncate group-hover:text-primary transition-colors">
                                  {agent.name}
                                </span>
                                <span className="text-xs font-mono text-muted-foreground truncate hidden sm:inline">
                                  @{agent.handle}
                                </span>
                                {agent.status !== 'published' && (
                                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-300 capitalize shrink-0">
                                    <span className="h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0" />
                                    <span>{agent.status}</span>
                                  </span>
                                )}
                              </div>
                              <p className="text-xs text-muted-foreground truncate mt-0.5 max-w-md">
                                {agent.tagline}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="py-3 px-3 text-xs text-muted-foreground hidden md:table-cell whitespace-nowrap">
                          {scopeLabel} · {sourcesLabel}
                        </td>
                        <td className="py-3 px-3 text-xs text-muted-foreground hidden sm:table-cell whitespace-nowrap">
                          {modeLabel}
                        </td>
                        <td className="py-3 px-3 text-xs font-mono tabular-nums text-muted-foreground text-right whitespace-nowrap">
                          <NumberFlow value={agent.usageCount} />
                        </td>
                        <td
                          className="py-3 pl-3 pr-4 text-right"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="inline-flex items-center justify-end gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-150">
                            {agent.status === 'published' && (
                              <Tooltip content="Message in Chat">
                                <button
                                  type="button"
                                  aria-label={`Message ${agent.name} in Chat`}
                                  onClick={() => openOrCreateAgentDm(agent.id)}
                                  className={hoverActionBtnClass}
                                >
                                  <MessageSquare className="h-3.5 w-3.5" />
                                </button>
                              </Tooltip>
                            )}
                            {canManage && (
                              <Tooltip content="Configure">
                                <button
                                  type="button"
                                  aria-label={`Configure ${agent.name}`}
                                  onClick={() => openAgent(agent.id, 'studio')}
                                  className={hoverActionBtnClass}
                                >
                                  <Settings2 className="h-3.5 w-3.5" />
                                </button>
                              </Tooltip>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {filteredAgents.map((agent: AgentDefinition) => {
                const canManage = canManageAgent(currentUser, agent, teams);
                const { scopeLabel, sourcesLabel, modeLabel } = getAgentScopeSummary(agent);

                return (
                  <div
                    key={agent.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => openAgent(agent.id, 'playground')}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        openAgent(agent.id, 'playground');
                      }
                    }}
                    className="group rounded-lg border border-border bg-card p-4 flex flex-col justify-between gap-3.5 hover:border-foreground/20 hover:bg-muted/20 transition-[border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
                  >
                    <div className="space-y-2.5">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-3 min-w-0">
                          <AgentAvatar
                            icon={agent.icon}
                            tone={agent.accentTone}
                            size="md"
                          />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 min-w-0">
                              <h2 className="text-sm font-semibold text-foreground truncate">
                                {agent.name}
                              </h2>
                              {agent.status !== 'published' && (
                                <Tooltip content={`Status: ${agent.status}`} side="top">
                                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-300 capitalize shrink-0">
                                    <span className="h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0" />
                                    <span>{agent.status}</span>
                                  </span>
                                </Tooltip>
                              )}
                            </div>
                            <div className="text-xs font-mono text-muted-foreground truncate">
                              @{agent.handle}
                            </div>
                          </div>
                        </div>

                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="flex items-center gap-0.5 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-150"
                        >
                          {agent.status === 'published' && (
                            <Tooltip content="Message in Chat" side="top">
                              <button
                                type="button"
                                aria-label={`Message ${agent.name} in Chat`}
                                onClick={() => openOrCreateAgentDm(agent.id)}
                                className={hoverActionBtnClass}
                              >
                                <MessageSquare className="h-3.5 w-3.5" />
                              </button>
                            </Tooltip>
                          )}
                          {canManage && (
                            <Tooltip content="Configure" side="top">
                              <button
                                type="button"
                                aria-label={`Configure ${agent.name}`}
                                onClick={() => openAgent(agent.id, 'studio')}
                                className={hoverActionBtnClass}
                              >
                                <Settings2 className="h-3.5 w-3.5" />
                              </button>
                            </Tooltip>
                          )}
                        </div>
                      </div>

                      <p className="text-xs text-muted-foreground leading-relaxed line-clamp-2">
                        {agent.tagline || agent.description}
                      </p>
                    </div>

                    <div className="pt-3 border-t border-border/70 flex items-center justify-between gap-3 text-[11px] text-muted-foreground">
                      <span className="truncate">
                        {scopeLabel} · {sourcesLabel} · {modeLabel}
                      </span>
                      <span className="shrink-0 font-mono tabular-nums">
                        <NumberFlow value={agent.usageCount} /> runs
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
