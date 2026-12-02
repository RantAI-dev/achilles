import React, { useEffect, useMemo, useState } from 'react';
import { Check, Lock } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type {
  AgentAccentTone,
  AgentAutonomyMode,
  AgentIconId,
  AgentToolId,
  AgentVisibility,
} from '../../types/achilles';
import {
  canViewProject,
  canViewSpace,
  getAllowedAgentVisibilities,
  isOrgAdmin,
  isTeamLead,
} from '../../lib/permissions';
import { AgentAvatar } from '../ui/AgentAvatar';
import { Button } from '../ui/button';
import { Dialog, DialogContent } from '../ui/dialog';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Select, type SelectOption } from '../ui/select';
import { Switch } from '../ui/switch';
import { cn } from '../../lib/cn';

const VISIBILITY_LABELS: Record<AgentVisibility, string> = {
  personal: 'Personal (Only me)',
  team: 'Team (Team members)',
  organization: 'Organization (All internal)',
  project: 'Project (Project members)',
};

const ICON_OPTIONS: { value: AgentIconId; label: string }[] = [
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

const TOOL_OPTIONS: { id: AgentToolId; label: string; hint: string }[] = [
  { id: 'search_workspace', label: 'Search Workspace', hint: 'Docs, wikis & Drive' },
  { id: 'search_tasks', label: 'Search Tasks', hint: 'Issues & blockers' },
  { id: 'search_meetings', label: 'Search Meetings', hint: 'Notes & action items' },
  { id: 'search_approvals', label: 'Search Approvals', hint: 'Requests & reviews' },
  { id: 'query_base', label: 'Query Base', hint: 'Structured tables' },
  { id: 'create_task', label: 'Create Task', hint: 'Confirm before write' },
  { id: 'draft_email', label: 'Draft Email', hint: 'Compose drafts' },
  { id: 'summarize_thread', label: 'Summarize Thread', hint: 'Channel recaps' },
];

function slugifyHandle(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'custom-agent'
  );
}

const inputClass =
  'w-full h-9 rounded-md border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 transition-[border-color,box-shadow] duration-150';

export const AgentDialog: React.FC = () => {
  const {
    agentDialogOpen,
    setAgentDialogOpen,
    currentUser,
    teams,
    spaces,
    projects,
    createAgent,
  } = useAchilles();

  const allowedVisibilities = useMemo(
    () => getAllowedAgentVisibilities(currentUser, teams),
    [currentUser, teams]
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

  const [name, setName] = useState('');
  const [handle, setHandle] = useState('');
  const [handleEdited, setHandleEdited] = useState(false);
  const [tagline, setTagline] = useState('');
  const [icon, setIcon] = useState<AgentIconId>('bot');
  const [accentTone, setAccentTone] = useState<AgentAccentTone>('blue');
  const [visibility, setVisibility] = useState<AgentVisibility>('personal');
  const [ownerTeamId, setOwnerTeamId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [instructions, setInstructions] = useState('');
  const [knowledgeSpaceIds, setKnowledgeSpaceIds] = useState<string[]>([]);
  const [knowledgeProjectIds, setKnowledgeProjectIds] = useState<string[]>([]);
  const [allowedTools, setAllowedTools] = useState<AgentToolId[]>([
    'search_workspace',
    'search_tasks',
  ]);
  const [autonomyMode, setAutonomyMode] = useState<AgentAutonomyMode>('read-only');
  const [allowExternalGuests, setAllowExternalGuests] = useState(false);
  const [starterPrompt1, setStarterPrompt1] = useState('');
  const [starterPrompt2, setStarterPrompt2] = useState('');

  useEffect(() => {
    if (!agentDialogOpen) return;
    const defaultVis = allowedVisibilities[0] ?? 'personal';
    setName('');
    setHandle('');
    setHandleEdited(false);
    setTagline('');
    setIcon('bot');
    setAccentTone('blue');
    setVisibility(defaultVis);
    setOwnerTeamId(eligibleTeams[0]?.id ?? '');
    setProjectId(viewableProjects[0]?.id ?? '');
    setInstructions(
      'Answer concisely using only verified workspace sources the user is permitted to access.'
    );
    setKnowledgeSpaceIds(viewableSpaces[0] ? [viewableSpaces[0].id] : []);
    setKnowledgeProjectIds([]);
    setAllowedTools(['search_workspace', 'search_tasks']);
    setAutonomyMode('read-only');
    setAllowExternalGuests(false);
    setStarterPrompt1('Summarize key updates from my bound sources');
    setStarterPrompt2('Identify open follow-ups and blockers');
  }, [agentDialogOpen, allowedVisibilities, eligibleTeams, viewableProjects, viewableSpaces]);

  const visibilityOptions = useMemo<SelectOption<AgentVisibility>[]>(
    () =>
      allowedVisibilities.map((v) => ({
        value: v,
        label: VISIBILITY_LABELS[v],
      })),
    [allowedVisibilities]
  );

  const teamOptions = useMemo<SelectOption<string>[]>(
    () =>
      eligibleTeams.map((t) => ({
        value: t.id,
        label: `${t.name} (@${t.handle})`,
      })),
    [eligibleTeams]
  );

  const projectOptions = useMemo<SelectOption<string>[]>(
    () =>
      viewableProjects.map((p) => ({
        value: p.id,
        label: `${p.key} · ${p.name}`,
      })),
    [viewableProjects]
  );

  const toggleSpace = (spaceId: string) => {
    setKnowledgeSpaceIds((prev) =>
      prev.includes(spaceId) ? prev.filter((id) => id !== spaceId) : [...prev, spaceId]
    );
  };

  const toggleProjectKnowledge = (projId: string) => {
    setKnowledgeProjectIds((prev) =>
      prev.includes(projId) ? prev.filter((id) => id !== projId) : [...prev, projId]
    );
  };

  const toggleTool = (toolId: AgentToolId) => {
    setAllowedTools((prev) =>
      prev.includes(toolId) ? prev.filter((id) => id !== toolId) : [...prev, toolId]
    );
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (allowedVisibilities.length === 0) return;

    const created = createAgent({
      name: name.trim() || 'Custom Workspace Agent',
      handle: handle.trim() || slugifyHandle(name),
      tagline:
        tagline.trim() ||
        'Workspace assistant grounded in selected knowledge sources.',
      icon,
      accentTone,
      visibility,
      status: 'published',
      ownerTeamId: visibility === 'team' ? ownerTeamId || undefined : undefined,
      projectId: visibility === 'project' ? projectId || undefined : undefined,
      instructions: instructions.trim(),
      starterPrompts: [starterPrompt1, starterPrompt2].filter((s) => s.trim().length > 0),
      knowledgeSpaceIds,
      knowledgeProjectIds:
        visibility === 'project' && projectId && !knowledgeProjectIds.includes(projectId)
          ? [...knowledgeProjectIds, projectId]
          : knowledgeProjectIds,
      knowledgeAssetIds: [],
      allowedTools: allowedTools.length > 0 ? allowedTools : ['search_workspace'],
      autonomyMode,
      allowExternalGuests: visibility === 'project' ? allowExternalGuests : false,
    });

    if (created) {
      setAgentDialogOpen(false);
    }
  };

  return (
    <Dialog open={agentDialogOpen} onOpenChange={setAgentDialogOpen}>
      <DialogContent
        title="New Agent"
        description="Set up an assistant scoped to your workspace permissions."
        className="max-w-2xl p-0 overflow-hidden max-h-[82vh] flex flex-col"
      >
        {allowedVisibilities.length === 0 ? (
          <div className="p-6 text-center space-y-3">
            <div className="mx-auto h-10 w-10 rounded-full bg-muted text-muted-foreground flex items-center justify-center">
              <Lock className="h-4 w-4" />
            </div>
            <p className="text-sm font-medium text-foreground">
              Agent creation is unavailable for External Guests
            </p>
            <p className="text-xs text-muted-foreground max-w-md mx-auto">
              Only internal workspace members, team leads, or admins can create new agents.
            </p>
            <div className="pt-2">
              <Button variant="outline" size="sm" onClick={() => setAgentDialogOpen(false)}>
                Close
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
            <div className="p-5 flex-1 min-h-0 overflow-y-auto divide-y divide-border">
              {/* Identity */}
              <div className="pb-5 space-y-4">
                <div className="flex items-start gap-3.5">
                  <div className="pt-5">
                    <AgentAvatar icon={icon} tone={accentTone} size="lg" />
                  </div>
                  <div className="flex-1 grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-foreground mb-1.5">
                        Name
                      </label>
                      <input
                        type="text"
                        required
                        value={name}
                        onChange={(e) => {
                          const val = e.target.value;
                          setName(val);
                          if (!handleEdited) {
                            setHandle(val ? slugifyHandle(val) : '');
                          }
                        }}
                        placeholder="e.g., Release Notes Helper"
                        className={inputClass}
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
                          value={handle}
                          onChange={(e) => {
                            setHandleEdited(true);
                            setHandle(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''));
                          }}
                          placeholder="release-helper"
                          className={cn(inputClass, 'pl-7 font-mono')}
                        />
                      </div>
                    </div>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-foreground mb-1.5">
                    Short Description
                  </label>
                  <input
                    type="text"
                    value={tagline}
                    onChange={(e) => setTagline(e.target.value)}
                    placeholder="Shown in Agents, Home, and Chat"
                    className={inputClass}
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-foreground mb-1.5">
                      Icon
                    </label>
                    <Select
                      value={icon}
                      onValueChange={(v) => setIcon(v)}
                      options={ICON_OPTIONS}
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
                          onClick={() => setAccentTone(t.value)}
                          title={t.label}
                          aria-label={t.label}
                          className={cn(
                            'h-4 w-4 rounded-full flex items-center justify-center transition-transform duration-150 cursor-pointer active:scale-[0.94]',
                            t.swatch,
                            accentTone === t.value
                              ? 'ring-2 ring-offset-2 ring-offset-background ring-foreground/80'
                              : 'opacity-70 hover:opacity-100'
                          )}
                        >
                          {accentTone === t.value && (
                            <Check className="h-2.5 w-2.5 text-white" />
                          )}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              {/* Access & Mode */}
              <div className="py-5 space-y-3.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-foreground mb-1.5">
                      Scope
                    </label>
                    <Select
                      value={visibility}
                      onValueChange={(v) => setVisibility(v)}
                      options={visibilityOptions}
                      aria-label="Agent visibility"
                      className="w-full"
                    />
                  </div>

                  {visibility === 'team' && eligibleTeams.length > 0 && (
                    <div>
                      <label className="block text-xs font-medium text-foreground mb-1.5">
                        Owning Team
                      </label>
                      <Select
                        value={ownerTeamId}
                        onValueChange={setOwnerTeamId}
                        options={teamOptions}
                        aria-label="Owning team"
                        className="w-full"
                      />
                    </div>
                  )}

                  {visibility === 'project' && viewableProjects.length > 0 && (
                    <div>
                      <label className="block text-xs font-medium text-foreground mb-1.5">
                        Project
                      </label>
                      <Select
                        value={projectId}
                        onValueChange={setProjectId}
                        options={projectOptions}
                        aria-label="Scoped project"
                        className="w-full"
                      />
                    </div>
                  )}

                  <div>
                    <label className="block text-xs font-medium text-foreground mb-1.5">
                      Action Approval
                    </label>
                    <SegmentedControl
                      value={autonomyMode}
                      onValueChange={setAutonomyMode}
                      fullWidth
                      size="md"
                      ariaLabel="Agent approval mode"
                      options={[
                        { value: 'read-only', label: 'Read-only' },
                        { value: 'hitl-confirm', label: 'Ask before write' },
                      ]}
                    />
                  </div>
                </div>

                {visibility === 'project' && (
                  <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/25 px-3.5 py-2.5">
                    <div>
                      <p className="text-xs font-medium text-foreground">
                        External Guests
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        Allow project guests in external channels to mention this agent.
                      </p>
                    </div>
                    <Switch
                      checked={allowExternalGuests}
                      onCheckedChange={setAllowExternalGuests}
                      aria-label="Allow external guests"
                    />
                  </div>
                )}
              </div>

              {/* Instructions & Starter Prompts */}
              <div className="py-5 space-y-3.5">
                <div>
                  <label className="block text-xs font-medium text-foreground mb-1.5">
                    Instructions
                  </label>
                  <textarea
                    rows={3}
                    value={instructions}
                    onChange={(e) => setInstructions(e.target.value)}
                    placeholder="Describe how the agent should answer and cite sources..."
                    className="w-full rounded-md border border-border bg-background px-3 py-2 text-xs font-mono leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 transition-[border-color,box-shadow] duration-150"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-foreground mb-1.5">
                      Starter Prompt 1
                    </label>
                    <input
                      type="text"
                      value={starterPrompt1}
                      onChange={(e) => setStarterPrompt1(e.target.value)}
                      className="w-full h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 transition-[border-color,box-shadow] duration-150"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-foreground mb-1.5">
                      Starter Prompt 2
                    </label>
                    <input
                      type="text"
                      value={starterPrompt2}
                      onChange={(e) => setStarterPrompt2(e.target.value)}
                      className="w-full h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 transition-[border-color,box-shadow] duration-150"
                    />
                  </div>
                </div>
              </div>

              {/* Knowledge & Capabilities */}
              <div className="pt-5 space-y-4">
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs font-medium text-foreground">
                      Knowledge Spaces
                    </label>
                    <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                      <Lock className="h-3 w-3" />
                      <span>Only accesses sources the user can view</span>
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    {viewableSpaces.map((sp) => {
                      const active = knowledgeSpaceIds.includes(sp.id);
                      return (
                        <button
                          key={sp.id}
                          type="button"
                          onClick={() => toggleSpace(sp.id)}
                          className={cn(
                            'flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-xs transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer',
                            active
                              ? 'border-foreground/25 bg-muted/60 text-foreground'
                              : 'border-border bg-background text-muted-foreground hover:text-foreground hover:bg-muted/30'
                          )}
                        >
                          <div className="min-w-0">
                            <div className="font-medium truncate">{sp.name}</div>
                            <div className="text-[10px] opacity-75 capitalize">
                              {sp.visibility}
                            </div>
                          </div>
                          <span
                            className={cn(
                              'h-4 w-4 shrink-0 rounded border flex items-center justify-center transition-colors duration-150',
                              active
                                ? 'bg-primary border-primary text-primary-foreground'
                                : 'border-border bg-background'
                            )}
                          >
                            {active && <Check className="h-3 w-3" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {viewableProjects.length > 0 && (
                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-foreground">
                      Projects (Optional)
                    </label>
                    <div className="flex flex-wrap gap-1.5">
                      {viewableProjects.map((proj) => {
                        const active = knowledgeProjectIds.includes(proj.id);
                        return (
                          <button
                            key={proj.id}
                            type="button"
                            onClick={() => toggleProjectKnowledge(proj.id)}
                            className={cn(
                              'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer',
                              active
                                ? 'border-foreground/30 bg-muted text-foreground'
                                : 'border-border bg-background text-muted-foreground hover:text-foreground'
                            )}
                          >
                            {active && <Check className="h-3 w-3 text-primary" />}
                            <span>{proj.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  <label className="block text-xs font-medium text-foreground">
                    Capabilities
                  </label>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                    {TOOL_OPTIONS.map((tool) => {
                      const active = allowedTools.includes(tool.id);
                      return (
                        <button
                          key={tool.id}
                          type="button"
                          onClick={() => toggleTool(tool.id)}
                          className={cn(
                            'rounded-md border px-2.5 py-1.5 text-left transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer',
                            active
                              ? 'border-foreground/25 bg-muted/60 text-foreground'
                              : 'border-border bg-background text-muted-foreground hover:text-foreground'
                          )}
                        >
                          <div className="text-[11px] font-medium truncate">{tool.label}</div>
                          <div className="text-[10px] opacity-70 truncate">{tool.hint}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 px-5 py-3.5 border-t border-border bg-muted/20 shrink-0">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setAgentDialogOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" size="sm">
                Create Agent
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
};
