import React, { useEffect, useMemo, useState } from 'react';
import NumberFlow from '@number-flow/react';
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  Code2,
  Copy,
  Database,
  Eye,
  Flag,
  Globe,
  Kanban,
  Layers,
  LayoutGrid,
  Link2,
  Maximize2,
  Minimize2,
  Plus,
  Search,
  Send,
  SlidersHorizontal,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import { useAchilles } from '../../../store/AchillesContext';
import type {
  BaseAccount,
  BaseAppLayout,
  BaseAppWidgets,
  BaseCustomApp,
  BaseMilestone,
  BaseRecord,
  BaseStage,
  WorkspaceAsset,
} from '../../../types/achilles';
import { Button } from '../../../components/ui/button';
import { Select, type SelectOption } from '../../../components/ui/select';
import { Switch } from '../../../components/ui/switch';
import { UserAvatar } from '../../../components/ui/UserAvatar';

const STAGES: BaseStage[] = ['Backlog', 'In Progress', 'Review', 'Done'];

const STAGE_OPTIONS: SelectOption<BaseStage>[] = STAGES.map((st) => ({
  value: st,
  label: st,
}));

const HEALTH_OPTIONS: SelectOption<BaseAccount['health']>[] = [
  { value: 'Healthy', label: 'Healthy' },
  { value: 'Expanding', label: 'Expanding' },
  { value: 'At Risk', label: 'At Risk' },
];

const PRIORITY_OPTIONS: SelectOption<BaseRecord['priority']>[] = [
  { value: 'P0', label: 'P0 · Critical' },
  { value: 'P1', label: 'P1 · High' },
  { value: 'P2', label: 'P2 · Normal' },
];

const DEPARTMENT_OPTIONS: SelectOption[] = [
  { value: 'Product', label: 'Product' },
  { value: 'Engineering', label: 'Engineering' },
  { value: 'Design', label: 'Design' },
  { value: 'Operations', label: 'Operations' },
  { value: 'Marketing', label: 'Marketing' },
  { value: 'Sales', label: 'Sales' },
];

const STARTER_PROMPTS = [
  'Build a Client Portal with live intake form',
  'Switch to Delivery Pipeline kanban view',
  'Build an Executive KPI & Budget Tracker',
  'Create an Intake & Triage Hub',
] as const;

const LAYOUT_PRESETS: {
  id: BaseAppLayout;
  label: string;
  subtitle: string;
  Icon: React.FC<{ className?: string }>;
}[] = [
  { id: 'portal', label: 'Client Portal', subtitle: 'Accounts + Milestones', Icon: LayoutGrid },
  { id: 'pipeline', label: 'Delivery Pipeline', subtitle: '4-stage Kanban', Icon: Kanban },
  { id: 'kpi_tracker', label: 'KPI Tracker', subtitle: 'Budget & Metrics', Icon: Layers },
  { id: 'intake_hub', label: 'Intake Hub', subtitle: 'Form + Triage Queue', Icon: Send },
];

const TABLE_LABELS: Record<'initiatives' | 'accounts' | 'milestones', string> = {
  initiatives: 'Initiatives',
  accounts: 'Accounts',
  milestones: 'Milestones',
};

const QUICK_TEMPLATES: {
  title: string;
  description: string;
  prompt: string;
  Icon: React.FC<{ className?: string }>;
}[] = [
  {
    title: 'Client Portal',
    description: 'Account health, active initiatives, and live milestone sign-offs.',
    prompt: 'Build a Client Portal with live intake form',
    Icon: LayoutGrid,
  },
  {
    title: 'Delivery Pipeline',
    description: 'Interactive 4-column Kanban with account tags and quick stage advances.',
    prompt: 'Build a Delivery Pipeline kanban view',
    Icon: Kanban,
  },
  {
    title: 'KPI Tracker',
    description: 'Department budget breakdown, stage progress, and executive table.',
    prompt: 'Build an Executive KPI & Budget Tracker',
    Icon: Layers,
  },
];

function nextMilestoneStatus(status: BaseMilestone['status']): BaseMilestone['status'] {
  if (status === 'Planned') return 'In Progress';
  if (status === 'In Progress') return 'Completed';
  return 'Planned';
}

function healthPillClass(health: BaseAccount['health']): string {
  if (health === 'Expanding') {
    return 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
  }
  if (health === 'At Risk') {
    return 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300';
  }
  return 'border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300';
}

function milestoneBadgeClass(status: BaseMilestone['status']): string {
  if (status === 'Completed') {
    return 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
  }
  if (status === 'In Progress') {
    return 'border-primary/30 bg-primary/10 text-primary';
  }
  return 'border-border bg-muted/60 text-muted-foreground';
}

function generateAppSdkCode(app: BaseCustomApp, asset: WorkspaceAsset): string {
  const tableHooks = app.sourceTables
    .map((tbl) => `  const ${tbl} = useBaseTable('${asset.id}', '${tbl}');`)
    .join('\n');

  const kpiBlock = app.widgets.showKpis
    ? `      <KpiStrip records={initiatives.rows} accounts={${
        app.sourceTables.includes('accounts') ? 'accounts.rows' : '[]'
      }} />\n`
    : '';

  const quickCreateBlock = app.widgets.showQuickCreate
    ? `      <QuickCreateBar onSubmit={(data) => createRecord('${asset.id}', data)} />\n`
    : '';

  const filterProps = [
    app.widgets.showSearch ? 'searchable' : null,
    app.widgets.showStageFilter ? 'stageFilter' : null,
    app.widgets.allowInlineStageUpdate
      ? `onStageChange={(id, stage) => updateRecord(id, { stage })}`
      : null,
    app.widgets.showAccountColumn ? 'showAccountRelation' : null,
  ]
    .filter(Boolean)
    .join('\n        ');

  return `import { useBaseTable, createRecord, updateRecord } from '@achilles/base-sdk';

export function ${app.name.replace(/[^a-zA-Z0-9]/g, '') || 'BaseCustomApp'}() {
${tableHooks}

  return (
    <AppCanvas
      title="${app.name}"
      layout="${app.layout}"
      published={${app.published}}
    >
${kpiBlock}${quickCreateBlock}      <DataView
        layout="${app.layout}"
        rows={initiatives.rows}
        ${filterProps}
      />
    </AppCanvas>
  );
}`;
}

export const BaseAppStudio: React.FC<{ asset: WorkspaceAsset; canEdit?: boolean }> = ({
  asset,
  canEdit = true,
}) => {
  const {
    organization,
    baseRecords,
    baseAccounts,
    baseMilestones,
    baseApps,
    addBaseRecord,
    updateBaseRecord,
    updateBaseRecordStage,
    updateBaseAccountHealth,
    updateBaseMilestoneStatus,
    createBaseAppFromPrompt,
    updateBaseApp,
    toggleBaseAppPublish,
    getUserById,
    showToast,
  } = useAchilles();

  const rows = useMemo(
    () => baseRecords.filter((r) => r.tableId === asset.id),
    [baseRecords, asset.id]
  );
  const accounts = useMemo(
    () => baseAccounts.filter((a) => a.baseAssetId === asset.id),
    [baseAccounts, asset.id]
  );
  const milestones = useMemo(
    () => baseMilestones.filter((m) => m.baseAssetId === asset.id),
    [baseMilestones, asset.id]
  );
  const apps = useMemo(
    () => baseApps.filter((a) => a.baseAssetId === asset.id),
    [baseApps, asset.id]
  );

  const [selectedAppId, setSelectedAppId] = useState<string>(() => apps[0]?.id ?? '');
  const [builderMode, setBuilderMode] = useState<'prompt' | 'manual'>('prompt');
  const [artifactTab, setArtifactTab] = useState<'live' | 'bindings' | 'code'>('live');
  const [fullPreview, setFullPreview] = useState(false);

  // Prompt AI states
  const [emptyPrompt, setEmptyPrompt] = useState('');
  const [promptInput, setPromptInput] = useState('');
  const [newAppBarOpen, setNewAppBarOpen] = useState(false);
  const [newAppPrompt, setNewAppPrompt] = useState('');

  // Live App runtime interaction states
  const [liveSearch, setLiveSearch] = useState('');
  const [liveStageFilter, setLiveStageFilter] = useState<BaseStage | 'All'>('All');
  const [quickTitle, setQuickTitle] = useState('');
  const [quickDept, setQuickDept] = useState('Product');
  const [quickAccountId, setQuickAccountId] = useState<string>('__none__');

  // Intake Hub specific states
  const [intakeTitle, setIntakeTitle] = useState('');
  const [intakeDept, setIntakeDept] = useState('Product');
  const [intakePriority, setIntakePriority] = useState<BaseRecord['priority']>('P1');
  const [intakeAccountId, setIntakeAccountId] = useState<string>('__none__');
  const [intakeNotes, setIntakeNotes] = useState('');

  // Keep selectedAppId synced with apps for this Base
  useEffect(() => {
    if (apps.length === 0) {
      if (selectedAppId) setSelectedAppId('');
      return;
    }
    if (!apps.some((a) => a.id === selectedAppId)) {
      setSelectedAppId(apps[0].id);
    }
  }, [apps, selectedAppId]);

  const activeApp = useMemo(
    () => apps.find((a) => a.id === selectedAppId) ?? apps[0] ?? null,
    [apps, selectedAppId]
  );

  const accountMap = useMemo(() => {
    const map = new Map<string, BaseAccount>();
    for (const acc of accounts) {
      map.set(acc.id, acc);
    }
    return map;
  }, [accounts]);

  const accountSelectOptions = useMemo<SelectOption[]>(() => {
    return [
      { value: '__none__', label: 'No Account' },
      ...accounts.map((a) => ({ value: a.id, label: a.name })),
    ];
  }, [accounts]);

  const appSelectOptions = useMemo<SelectOption[]>(
    () => apps.map((a) => ({ value: a.id, label: a.name })),
    [apps]
  );

  const filteredRows = useMemo(() => {
    if (!activeApp) return rows;
    const q = activeApp.widgets.showSearch ? liveSearch.trim().toLowerCase() : '';
    return rows.filter((r) => {
      if (activeApp.widgets.showStageFilter && liveStageFilter !== 'All' && r.stage !== liveStageFilter) {
        return false;
      }
      if (q) {
        const accName = r.accountId ? accountMap.get(r.accountId)?.name.toLowerCase() ?? '' : '';
        const matches =
          r.title.toLowerCase().includes(q) ||
          r.department.toLowerCase().includes(q) ||
          accName.includes(q);
        if (!matches) return false;
      }
      return true;
    });
  }, [activeApp, rows, liveSearch, liveStageFilter, accountMap]);

  const totalBudget = useMemo(
    () => rows.reduce((sum, r) => sum + (r.budget || 0), 0),
    [rows]
  );
  const inProgressCount = useMemo(
    () => rows.filter((r) => r.stage === 'In Progress').length,
    [rows]
  );
  const doneCount = useMemo(
    () => rows.filter((r) => r.stage === 'Done').length,
    [rows]
  );

  const handleCreateAppFromPrompt = (rawPrompt: string) => {
    if (!canEdit) return;
    const trimmed = rawPrompt.trim();
    if (!trimmed) return;
    const created = createBaseAppFromPrompt(asset.id, trimmed);
    if (!created) return;
    setSelectedAppId(created.id);
    setArtifactTab('live');
    setPromptInput('');
    setEmptyPrompt('');
    setNewAppPrompt('');
    setNewAppBarOpen(false);
  };

  const handleRefineActiveApp = (rawPrompt: string) => {
    if (!canEdit) return;
    if (!activeApp) return;
    const trimmed = rawPrompt.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();

    let nextLayout: BaseAppLayout = activeApp.layout;
    if (lower.includes('portal') || lower.includes('client')) {
      nextLayout = 'portal';
    } else if (lower.includes('pipeline') || lower.includes('kanban') || lower.includes('board')) {
      nextLayout = 'pipeline';
    } else if (
      lower.includes('kpi') ||
      lower.includes('tracker') ||
      lower.includes('budget') ||
      lower.includes('metric') ||
      lower.includes('analytics')
    ) {
      nextLayout = 'kpi_tracker';
    } else if (lower.includes('intake') || lower.includes('triage') || lower.includes('hub') || lower.includes('form')) {
      nextLayout = 'intake_hub';
    }

    const nextWidgets: BaseAppWidgets = { ...activeApp.widgets };
    if (lower.includes('hide kpi') || lower.includes('no kpi') || lower.includes('remove kpi')) {
      nextWidgets.showKpis = false;
    } else if (lower.includes('show kpi') || lower.includes('kpi')) {
      nextWidgets.showKpis = true;
    }

    if (lower.includes('hide quick') || lower.includes('no quick') || lower.includes('hide form')) {
      nextWidgets.showQuickCreate = false;
    } else if (lower.includes('quick create') || lower.includes('intake form') || lower.includes('add form')) {
      nextWidgets.showQuickCreate = true;
    }

    if (lower.includes('hide search') || lower.includes('no search')) {
      nextWidgets.showSearch = false;
    } else if (lower.includes('show search') || lower.includes('search')) {
      nextWidgets.showSearch = true;
    }

    if (lower.includes('hide filter') || lower.includes('no filter') || lower.includes('hide stage')) {
      nextWidgets.showStageFilter = false;
    } else if (lower.includes('stage filter') || lower.includes('show filter')) {
      nextWidgets.showStageFilter = true;
    }

    if (lower.includes('hide account') || lower.includes('no account')) {
      nextWidgets.showAccountColumn = false;
    } else if (lower.includes('account') || lower.includes('client')) {
      nextWidgets.showAccountColumn = true;
    }

    if (lower.includes('inline')) {
      nextWidgets.allowInlineStageUpdate = true;
    }

    const nextTables = new Set(activeApp.sourceTables);
    if (lower.includes('account') || lower.includes('client') || nextLayout === 'portal') {
      nextTables.add('accounts');
    }
    if (lower.includes('milestone') || nextLayout === 'portal') {
      nextTables.add('milestones');
    }

    updateBaseApp(activeApp.id, {
      layout: nextLayout,
      widgets: nextWidgets,
      sourceTables: Array.from(nextTables),
      promptHistory: [...activeApp.promptHistory, trimmed],
    });
    setPromptInput('');
    setArtifactTab('live');
    showToast('App updated in Studio', `Applied prompt to "${activeApp.name}".`, 'ai');
  };

  const handleToggleTableBinding = (tableKey: 'initiatives' | 'accounts' | 'milestones') => {
    if (!canEdit) return;
    if (!activeApp) return;
    const exists = activeApp.sourceTables.includes(tableKey);
    if (exists && activeApp.sourceTables.length === 1) {
      showToast('At least one table required', 'An app must stay bound to at least one Base table.', 'info');
      return;
    }
    const nextTables = exists
      ? activeApp.sourceTables.filter((t) => t !== tableKey)
      : [...activeApp.sourceTables, tableKey];
    updateBaseApp(activeApp.id, { sourceTables: nextTables });
  };

  const handleQuickCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    if (!quickTitle.trim()) return;
    const boundAccountId = quickAccountId !== '__none__' ? quickAccountId : undefined;
    addBaseRecord(asset.id, quickTitle.trim(), quickDept.trim() || 'Product', {
      accountId: boundAccountId,
    });
    setQuickTitle('');
    setQuickAccountId('__none__');
  };

  const handleIntakeSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    if (!intakeTitle.trim()) return;
    const boundAccountId = intakeAccountId !== '__none__' ? intakeAccountId : undefined;
    addBaseRecord(asset.id, intakeTitle.trim(), intakeDept, {
      accountId: boundAccountId,
      priority: intakePriority,
      notes: intakeNotes.trim() || 'Submitted via Intake Hub app.',
    });
    setIntakeTitle('');
    setIntakeNotes('');
    setIntakeAccountId('__none__');
  };

  const handleCopyShareLink = () => {
    if (!activeApp) return;
    const url = `${organization.appBaseUrl}/${activeApp.shareSlug}`;
    navigator.clipboard?.writeText(url).catch(() => {});
    showToast('Published link copied', url, 'success');
  };

  const generatedCode = useMemo(
    () => (activeApp ? generateAppSdkCode(activeApp, asset) : ''),
    [activeApp, asset]
  );

  const handleCopyCode = () => {
    if (!generatedCode) return;
    navigator.clipboard?.writeText(generatedCode).catch(() => {});
    showToast('Code copied', 'Copied @achilles/base-sdk snippet to clipboard.', 'success');
  };

  // Empty State when Base has no apps yet
  if (apps.length === 0 || !activeApp) {
    return (
      <div className="flex-1 overflow-y-auto bg-muted/25 p-6 pb-24 flex items-center justify-center">
        <div className="w-full max-w-2xl rounded-xl border border-border bg-card shadow-sm p-6 space-y-5">
          <div className="flex items-start gap-3">
            <div className="h-10 w-10 rounded-lg border border-primary/25 bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <span className="text-xs font-mono uppercase tracking-wider text-primary font-semibold">
                Base App Studio
              </span>
              <h2 className="text-lg font-semibold tracking-[-0.02em] text-foreground mt-0.5">
                {canEdit
                  ? `Build a live app on top of ${asset.title}`
                  : `No apps created for ${asset.title}`}
              </h2>
              <p className="text-sm text-muted-foreground mt-1">
                {canEdit
                  ? `Turn your relational tables (${rows.length} initiatives, ${accounts.length} accounts, ${milestones.length} milestones) into an interactive internal portal or tracker.`
                  : 'You have read-only access to this Base. Editors can create and publish internal apps from this studio.'}
              </p>
            </div>
          </div>

          {canEdit && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {QUICK_TEMPLATES.map(({ title, description, prompt, Icon }) => (
                  <button
                    key={title}
                    type="button"
                    onClick={() => handleCreateAppFromPrompt(prompt)}
                    className="group text-left rounded-lg border border-border bg-background hover:border-primary/50 p-3.5 transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer space-y-2"
                  >
                    <div className="flex items-center justify-between">
                      <Icon className="h-4 w-4 text-primary" />
                      <ArrowRight className="h-3.5 w-3.5 text-muted-foreground group-hover:text-primary transition-colors" />
                    </div>
                    <p className="text-sm font-semibold text-foreground">{title}</p>
                    <p className="text-xs text-muted-foreground leading-relaxed">{description}</p>
                  </button>
                ))}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleCreateAppFromPrompt(emptyPrompt);
                }}
                className="space-y-2.5 pt-1"
              >
                <label className="block text-xs font-medium text-muted-foreground">
                  Or describe the app you want to generate
                </label>
                <textarea
                  value={emptyPrompt}
                  onChange={(e) => setEmptyPrompt(e.target.value)}
                  rows={3}
                  placeholder="e.g. Build a Client Portal showing account health, active initiatives, and a quick intake form..."
                  className="w-full rounded-lg border border-input bg-background px-3 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary resize-none"
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground tabular-nums">
                    Wired directly to {asset.title} · Read/Write live CRUD
                  </span>
                  <Button type="submit" disabled={!emptyPrompt.trim()}>
                    <Wand2 className="h-4 w-4" />
                    Generate Live App
                  </Button>
                </div>
              </form>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex min-h-0 overflow-hidden bg-background">
      {/* Left Builder Panel (collapsible when fullPreview is toggled on) */}
      {!fullPreview && (
        <aside className="w-[340px] shrink-0 border-r border-border bg-card flex flex-col min-h-0">
          {/* App Selector + New */}
          <div className="p-3 border-b border-border space-y-2.5 shrink-0">
            <div className="flex items-center gap-2">
              <Select
                value={activeApp.id}
                onValueChange={setSelectedAppId}
                options={appSelectOptions}
                aria-label="Select Base app"
                className="flex-1 min-w-0"
              />
              {canEdit && (
                <Button
                  variant={newAppBarOpen ? 'secondary' : 'outline'}
                  size="md"
                  onClick={() => setNewAppBarOpen((v) => !v)}
                  className="shrink-0"
                >
                  <Plus className="h-4 w-4" />
                  New
                </Button>
              )}
            </div>

            {canEdit && newAppBarOpen && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleCreateAppFromPrompt(newAppPrompt);
                }}
                className="rounded-lg border border-border bg-muted/40 p-2.5 space-y-2"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">Create fresh app</span>
                  <button
                    type="button"
                    onClick={() => setNewAppBarOpen(false)}
                    aria-label="Close new app prompt"
                    className="text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <input
                  type="text"
                  autoFocus
                  value={newAppPrompt}
                  onChange={(e) => setNewAppPrompt(e.target.value)}
                  placeholder="Describe app (e.g. Sales Pipeline)..."
                  className="w-full h-9 rounded-md border border-input bg-background px-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
                <div className="flex justify-end">
                  <Button type="submit" size="sm" disabled={!newAppPrompt.trim()}>
                    <Sparkles className="h-3.5 w-3.5" />
                    Create App
                  </Button>
                </div>
              </form>
            )}

            {/* Mode Segmented Toggle: Prompt AI | Manual */}
            <div className="grid grid-cols-2 gap-1 rounded-md bg-muted/70 p-0.5">
              <button
                type="button"
                onClick={() => setBuilderMode('prompt')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-[5px] h-8 text-xs font-medium transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] ${
                  builderMode === 'prompt'
                    ? 'bg-background text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Sparkles className="h-3.5 w-3.5 text-primary" />
                Prompt AI
              </button>
              <button
                type="button"
                onClick={() => setBuilderMode('manual')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-[5px] h-8 text-xs font-medium transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] ${
                  builderMode === 'manual'
                    ? 'bg-background text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                Manual
              </button>
            </div>
          </div>

          {/* Builder Body */}
          <div className="flex-1 overflow-y-auto p-3.5 pb-10 space-y-4">
            {builderMode === 'prompt' ? (
              <>
                {/* Prompt History */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Prompt History
                    </span>
                    <span className="text-xs font-mono text-muted-foreground tabular-nums">
                      {activeApp.promptHistory.length}
                    </span>
                  </div>
                  <div className="space-y-1.5">
                    {activeApp.promptHistory.map((item, idx) => (
                      <div
                        key={`${idx}-${item.slice(0, 12)}`}
                        className="rounded-md border border-border bg-muted/35 px-2.5 py-2 text-xs text-foreground/90 leading-relaxed"
                      >
                        <span className="font-mono text-[11px] text-primary mr-1.5">#{idx + 1}</span>
                        {item}
                      </div>
                    ))}
                  </div>
                </div>

                {canEdit ? (
                  <>
                    {/* 4 Clickable Starter / Refinement Prompts */}
                    <div className="space-y-2">
                      <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground block">
                        Quick Prompts
                      </span>
                      <div className="space-y-1.5">
                        {STARTER_PROMPTS.map((starter) => (
                          <button
                            key={starter}
                            type="button"
                            onClick={() => setPromptInput(starter)}
                            className="w-full text-left rounded-md border border-border bg-background hover:border-primary/45 hover:bg-muted/40 px-2.5 py-2 text-xs text-foreground transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer flex items-center justify-between gap-2"
                          >
                            <span className="truncate">{starter}</span>
                            <ArrowRight className="h-3 w-3 text-muted-foreground shrink-0" />
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Prompt Textarea & Actions */}
                    <div className="space-y-2 pt-1 border-t border-border">
                      <label className="block text-xs font-medium text-foreground">
                        Refine or generate app
                      </label>
                      <textarea
                        value={promptInput}
                        onChange={(e) => setPromptInput(e.target.value)}
                        rows={3}
                        placeholder="e.g. Switch to Delivery Pipeline kanban view, hide kpi, show account..."
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary resize-none"
                      />
                      <div className="grid grid-cols-2 gap-2">
                        <Button
                          variant="default"
                          size="md"
                          disabled={!promptInput.trim()}
                          onClick={() => handleRefineActiveApp(promptInput)}
                        >
                          <Wand2 className="h-4 w-4" />
                          Update App
                        </Button>
                        <Button
                          variant="outline"
                          size="md"
                          disabled={!promptInput.trim()}
                          onClick={() => handleCreateAppFromPrompt(promptInput)}
                        >
                          <Plus className="h-4 w-4" />
                          New App
                        </Button>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="rounded-md border border-border bg-muted/25 px-3 py-2.5 text-xs text-muted-foreground">
                    Read-only mode: you can inspect this app&apos;s prompt history, bindings, and SDK code.
                  </div>
                )}
              </>
            ) : (
              <>
                {/* Manual Builder: Name & Description */}
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-medium text-muted-foreground mb-1">
                      App Name
                    </label>
                    <input
                      type="text"
                      readOnly={!canEdit}
                      value={activeApp.name}
                      onChange={(e) => {
                        if (!canEdit) return;
                        updateBaseApp(activeApp.id, { name: e.target.value });
                      }}
                      className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:border-primary read-only:opacity-80"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-muted-foreground mb-1">
                      Description
                    </label>
                    <textarea
                      rows={2}
                      readOnly={!canEdit}
                      value={activeApp.description}
                      onChange={(e) => {
                        if (!canEdit) return;
                        updateBaseApp(activeApp.id, { description: e.target.value });
                      }}
                      className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:border-primary resize-none read-only:opacity-80"
                    />
                  </div>
                </div>

                {/* Layout Preset 2x2 Picker */}
                <div className="space-y-2 pt-3 border-t border-border">
                  <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground block">
                    Layout Preset
                  </span>
                  <div className="grid grid-cols-2 gap-2">
                    {LAYOUT_PRESETS.map(({ id, label, subtitle, Icon }) => {
                      const active = activeApp.layout === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          disabled={!canEdit}
                          onClick={() => {
                            if (!canEdit) return;
                            updateBaseApp(activeApp.id, { layout: id });
                          }}
                          className={`rounded-lg border p-2.5 text-left transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] disabled:pointer-events-none disabled:opacity-75 cursor-pointer space-y-1 ${
                            active
                              ? 'border-primary bg-primary/[0.06]'
                              : 'border-border bg-background hover:border-primary/40'
                          }`}
                        >
                          <Icon
                            className={`h-4 w-4 ${active ? 'text-primary' : 'text-muted-foreground'}`}
                          />
                          <p className="text-xs font-semibold text-foreground">{label}</p>
                          <p className="text-[11px] text-muted-foreground">{subtitle}</p>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Bound Base Tables */}
                <div className="space-y-2 pt-3 border-t border-border">
                  <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground block">
                    Bound Base Tables
                  </span>
                  <div className="space-y-1.5">
                    {(['initiatives', 'accounts', 'milestones'] as const).map((tbl) => {
                      const checked = activeApp.sourceTables.includes(tbl);
                      const count =
                        tbl === 'initiatives'
                          ? rows.length
                          : tbl === 'accounts'
                            ? accounts.length
                            : milestones.length;
                      return (
                        <label
                          key={tbl}
                          className={`flex items-center justify-between rounded-md border border-border bg-background px-3 py-2 text-sm transition-colors ${
                            canEdit ? 'cursor-pointer hover:bg-muted/35' : 'opacity-80'
                          }`}
                        >
                          <span className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              disabled={!canEdit}
                              checked={checked}
                              onChange={() => handleToggleTableBinding(tbl)}
                              className="h-4 w-4 rounded border-border accent-primary cursor-pointer disabled:cursor-default"
                            />
                            <span className="font-medium text-foreground">{TABLE_LABELS[tbl]}</span>
                          </span>
                          <span className="text-xs font-mono text-muted-foreground tabular-nums">
                            {count}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                {/* Live Widgets Switches */}
                <div className="space-y-2.5 pt-3 border-t border-border">
                  <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground block">
                    Live Widgets
                  </span>
                  {(
                    [
                      { key: 'showKpis', label: 'KPI Summary Strip' },
                      { key: 'showQuickCreate', label: 'Quick-Add Form' },
                      { key: 'showStageFilter', label: 'Stage Filter' },
                      { key: 'showSearch', label: 'Live Search' },
                      { key: 'allowInlineStageUpdate', label: 'Inline Stage Edit' },
                      { key: 'showAccountColumn', label: 'Account Relation Column' },
                    ] as const
                  ).map(({ key, label }) => (
                    <div key={key} className="flex items-center justify-between gap-2 py-0.5">
                      <span className="text-sm text-foreground">{label}</span>
                      <Switch
                        disabled={!canEdit}
                        checked={activeApp.widgets[key]}
                        onCheckedChange={(checked) => {
                          if (!canEdit) return;
                          updateBaseApp(activeApp.id, {
                            widgets: { ...activeApp.widgets, [key]: checked },
                          });
                        }}
                        aria-label={label}
                      />
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </aside>
      )}

      {/* Right Artifact Workspace */}
      <div className="flex-1 min-w-0 flex flex-col bg-muted/25">
        {/* Artifact Top Bar */}
        <div className="h-12 px-4 border-b border-border bg-card flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="text-sm font-semibold text-foreground truncate">{activeApp.name}</span>
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium shrink-0 ${
                activeApp.published
                  ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                  : 'border-border bg-muted/60 text-muted-foreground'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  activeApp.published ? 'bg-emerald-500' : 'bg-muted-foreground/60'
                }`}
              />
              {activeApp.published ? 'Published' : 'Draft'}
            </span>
            <span className="hidden lg:inline-flex items-center gap-1.5 text-xs font-mono text-muted-foreground tabular-nums shrink-0">
              <Database className="h-3.5 w-3.5 text-primary" />
              Live DB · {rows.length} rows
            </span>
          </div>

          {/* Center View Tabs */}
          <div className="flex items-center gap-1 rounded-md bg-muted/60 p-0.5 shrink-0">
            {(
              [
                { id: 'live', label: 'Live App', Icon: Eye },
                { id: 'bindings', label: 'Data Bindings', Icon: Link2 },
                { id: 'code', label: 'Code', Icon: Code2 },
              ] as const
            ).map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setArtifactTab(id)}
                className={`inline-flex items-center gap-1.5 rounded-[5px] px-2.5 py-1 text-xs font-medium transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] ${
                  artifactTab === id
                    ? 'bg-background text-primary shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
              </button>
            ))}
          </div>

          {/* Right Actions */}
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setFullPreview((v) => !v)}
              title={fullPreview ? 'Show builder panel' : 'Full preview'}
            >
              {fullPreview ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
              <span className="hidden xl:inline">{fullPreview ? 'Show Builder' : 'Full Preview'}</span>
            </Button>

            {activeApp.published && (
              <Button variant="outline" size="sm" onClick={handleCopyShareLink}>
                <Copy className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Copy Link</span>
              </Button>
            )}

            {canEdit && (
              <Button
                variant={activeApp.published ? 'outline' : 'default'}
                size="sm"
                onClick={() => toggleBaseAppPublish(activeApp.id)}
              >
                <Globe className="h-3.5 w-3.5" />
                {activeApp.published ? 'Unpublish' : 'Publish'}
              </Button>
            )}
          </div>
        </div>

        {/* Artifact Content Area */}
        <div className="flex-1 overflow-y-auto p-5 pb-24">
          {artifactTab === 'live' && (
            <div className="max-w-5xl mx-auto rounded-xl border border-border bg-background shadow-sm overflow-hidden">
              {/* In-App Header */}
              <div className="px-5 py-4 border-b border-border bg-card flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="text-base font-semibold tracking-tight text-foreground">
                      {activeApp.name}
                    </h2>
                    <span className="rounded border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-mono text-muted-foreground">
                      {activeApp.layout}
                    </span>
                  </div>
                  <p className="text-sm text-muted-foreground mt-0.5">{activeApp.description}</p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {activeApp.sourceTables.map((tbl) => (
                    <span
                      key={tbl}
                      className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-foreground/85"
                    >
                      <Database className="h-3 w-3 text-primary" />
                      {TABLE_LABELS[tbl]}
                    </span>
                  ))}
                </div>
              </div>

              <div className="p-5 space-y-5">
                {/* KPI Summary Strip */}
                {activeApp.widgets.showKpis && (
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                    <div className="rounded-lg border border-border bg-card p-3.5">
                      <p className="text-xs text-muted-foreground">Total Records</p>
                      <p className="text-xl font-bold font-mono text-foreground mt-1 tabular-nums">
                        <NumberFlow value={rows.length} />
                      </p>
                    </div>
                    <div className="rounded-lg border border-border bg-card p-3.5">
                      <p className="text-xs text-muted-foreground">In Progress</p>
                      <p className="text-xl font-bold font-mono text-primary mt-1 tabular-nums">
                        <NumberFlow value={inProgressCount} />
                      </p>
                    </div>
                    <div className="rounded-lg border border-border bg-card p-3.5">
                      <p className="text-xs text-muted-foreground">Completed</p>
                      <p className="text-xl font-bold font-mono text-emerald-600 dark:text-emerald-400 mt-1 tabular-nums">
                        <NumberFlow value={doneCount} />
                      </p>
                    </div>
                    <div className="rounded-lg border border-border bg-card p-3.5">
                      <p className="text-xs text-muted-foreground">
                        {totalBudget > 0 ? 'Total Budget' : 'Linked Accounts'}
                      </p>
                      <p className="text-xl font-bold font-mono text-foreground mt-1 tabular-nums">
                        {totalBudget > 0 ? (
                          <>
                            $<NumberFlow value={totalBudget} />
                          </>
                        ) : (
                          <NumberFlow value={accounts.length} />
                        )}
                      </p>
                    </div>
                  </div>
                )}

                {/* Search & Stage Filter Bar */}
                {(activeApp.widgets.showSearch || activeApp.widgets.showStageFilter) && (
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    {activeApp.widgets.showSearch && (
                      <div className="relative flex-1 min-w-[200px] max-w-xs">
                        <Search className="h-4 w-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type="text"
                          value={liveSearch}
                          onChange={(e) => setLiveSearch(e.target.value)}
                          placeholder="Search initiatives or accounts..."
                          className="w-full h-9 rounded-md border border-border bg-card pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                        />
                      </div>
                    )}

                    {activeApp.widgets.showStageFilter && (
                      <div className="flex flex-wrap items-center gap-1 rounded-md bg-muted/60 p-0.5">
                        {(['All', ...STAGES] as const).map((st) => (
                          <button
                            key={st}
                            type="button"
                            onClick={() => setLiveStageFilter(st)}
                            className={`rounded-[5px] px-2.5 py-1 text-xs font-medium transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] ${
                              liveStageFilter === st
                                ? 'bg-background text-primary shadow-2xs'
                                : 'text-muted-foreground hover:text-foreground'
                            }`}
                          >
                            {st}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Quick-Add Form (for portal / pipeline / kpi_tracker; intake_hub has dedicated left form) */}
                {activeApp.widgets.showQuickCreate && activeApp.layout !== 'intake_hub' && (
                  <form
                    onSubmit={handleQuickCreateSubmit}
                    className="rounded-lg border border-border bg-muted/30 p-3 flex flex-wrap items-center gap-2"
                  >
                    <input
                      type="text"
                      disabled={!canEdit}
                      value={quickTitle}
                      onChange={(e) => setQuickTitle(e.target.value)}
                      placeholder={canEdit ? 'Quick-add initiative title...' : 'Quick-add disabled (read-only)'}
                      className="flex-1 min-w-[200px] h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary disabled:opacity-60"
                    />
                    <Select
                      disabled={!canEdit}
                      value={quickDept}
                      onValueChange={setQuickDept}
                      options={DEPARTMENT_OPTIONS}
                      aria-label="Department"
                      className="w-36"
                    />
                    {accounts.length > 0 && (
                      <Select
                        disabled={!canEdit}
                        value={quickAccountId}
                        onValueChange={setQuickAccountId}
                        options={accountSelectOptions}
                        aria-label="Link Account"
                        className="w-44"
                      />
                    )}
                    <Button type="submit" size="md" disabled={!canEdit || !quickTitle.trim()}>
                      <Plus className="h-4 w-4" />
                      Add to Base
                    </Button>
                  </form>
                )}

                {/* Layout 1: Client Portal */}
                {activeApp.layout === 'portal' && (
                  <div className="space-y-5">
                    {/* Linked Accounts Cards */}
                    {activeApp.sourceTables.includes('accounts') && accounts.length > 0 && (
                      <div className="space-y-2.5">
                        <div className="flex items-center justify-between">
                          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                            Linked Client Accounts
                          </h3>
                          <span className="text-xs font-mono text-muted-foreground tabular-nums">
                            {accounts.length} accounts
                          </span>
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                          {accounts.map((acc) => {
                            const linkedCount = rows.filter((r) => r.accountId === acc.id).length;
                            return (
                              <div
                                key={acc.id}
                                className="rounded-lg border border-border bg-card p-3.5 space-y-2.5"
                              >
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <p className="text-sm font-semibold text-foreground truncate">
                                      {acc.name}
                                    </p>
                                    <p className="text-xs text-muted-foreground">
                                      {acc.segment} · {acc.region}
                                    </p>
                                  </div>
                                  <span
                                    className={`rounded-md border px-2 py-0.5 text-[11px] font-medium shrink-0 ${healthPillClass(
                                      acc.health
                                    )}`}
                                  >
                                    {acc.health}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between gap-2 pt-1 border-t border-border/70">
                                  <div className="text-xs text-muted-foreground tabular-nums">
                                    <span className="font-mono font-semibold text-foreground">
                                      {linkedCount}
                                    </span>{' '}
                                    initiatives · ${acc.arr.toLocaleString()}
                                  </div>
                                  <Select
                                    size="sm"
                                    disabled={!canEdit}
                                    value={acc.health}
                                    onValueChange={(next) => {
                                      if (!canEdit) return;
                                      updateBaseAccountHealth(acc.id, next);
                                    }}
                                    options={HEALTH_OPTIONS}
                                    aria-label={`Health for ${acc.name}`}
                                    className="w-28"
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Live Initiatives + Linked Milestones */}
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          Live Initiatives
                        </h3>
                        <span className="text-xs font-mono text-muted-foreground tabular-nums">
                          {filteredRows.length} visible
                        </span>
                      </div>

                      {filteredRows.length === 0 ? (
                        <div className="rounded-lg border border-border bg-muted/25 py-10 text-center text-sm text-muted-foreground">
                          No initiatives match your current filter.
                        </div>
                      ) : (
                        <div className="divide-y divide-border rounded-lg border border-border bg-card overflow-hidden">
                          {filteredRows.map((rec) => {
                            const owner = getUserById(rec.ownerId);
                            const acc = rec.accountId ? accountMap.get(rec.accountId) : undefined;
                            const recMilestones = activeApp.sourceTables.includes('milestones')
                              ? milestones.filter((m) => m.recordId === rec.id)
                              : [];
                            return (
                              <div key={rec.id} className="p-4 space-y-2.5">
                                <div className="flex flex-wrap items-center justify-between gap-3">
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="text-sm font-semibold text-foreground">
                                        {rec.title}
                                      </span>
                                      <span className="rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[11px] font-mono font-semibold text-muted-foreground">
                                        {rec.priority}
                                      </span>
                                      {activeApp.widgets.showAccountColumn && acc && (
                                        <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-2 py-0.5 text-xs text-foreground/85">
                                          <Building2 className="h-3 w-3 text-primary" />
                                          {acc.name}
                                        </span>
                                      )}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-3 mt-1 text-xs text-muted-foreground">
                                      <span className="inline-flex items-center gap-1.5">
                                        <UserAvatar user={owner} size="xs" />
                                        {owner.name}
                                      </span>
                                      <span>{rec.department}</span>
                                      <span className="font-mono tabular-nums">
                                        Due {rec.targetDate}
                                      </span>
                                      {rec.budget > 0 && (
                                        <span className="font-mono tabular-nums">
                                          ${rec.budget.toLocaleString()}
                                        </span>
                                      )}
                                    </div>
                                  </div>

                                  {activeApp.widgets.allowInlineStageUpdate ? (
                                    <Select
                                      size="sm"
                                      disabled={!canEdit}
                                      value={rec.stage}
                                      onValueChange={(next) => {
                                        if (!canEdit) return;
                                        updateBaseRecordStage(rec.id, next);
                                      }}
                                      options={STAGE_OPTIONS}
                                      aria-label={`Stage for ${rec.title}`}
                                      className="w-32 shrink-0"
                                    />
                                  ) : (
                                    <span className="rounded-md border border-border bg-muted/50 px-2.5 py-1 text-xs font-medium text-foreground">
                                      {rec.stage}
                                    </span>
                                  )}
                                </div>

                                {recMilestones.length > 0 && (
                                  <div className="pl-3 border-l-2 border-border space-y-1.5">
                                    {recMilestones.map((ms) => (
                                      <div
                                        key={ms.id}
                                        className="flex items-center justify-between gap-2 text-xs"
                                      >
                                        <div className="flex items-center gap-2 min-w-0">
                                          <Flag className="h-3 w-3 text-muted-foreground shrink-0" />
                                          <span className="text-foreground/90 truncate">
                                            {ms.title}
                                          </span>
                                          <span className="text-muted-foreground font-mono tabular-nums shrink-0">
                                            {ms.dueDate}
                                          </span>
                                        </div>
                                        {canEdit ? (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              updateBaseMilestoneStatus(
                                                ms.id,
                                                nextMilestoneStatus(ms.status)
                                              )
                                            }
                                            className={`rounded border px-2 py-0.5 text-[11px] font-medium transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer shrink-0 ${milestoneBadgeClass(
                                              ms.status
                                            )}`}
                                            title="Click to cycle milestone status"
                                          >
                                            {ms.status}
                                          </button>
                                        ) : (
                                          <span
                                            className={`rounded border px-2 py-0.5 text-[11px] font-medium shrink-0 ${milestoneBadgeClass(
                                              ms.status
                                            )}`}
                                          >
                                            {ms.status}
                                          </span>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* Layout 2: Delivery Pipeline (4-column Interactive Kanban) */}
                {activeApp.layout === 'pipeline' && (
                  <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                    {STAGES.map((stage) => {
                      const colRows = filteredRows.filter((r) => r.stage === stage);
                      const nextStage = STAGES[(STAGES.indexOf(stage) + 1) % STAGES.length];
                      return (
                        <div
                          key={stage}
                          className="rounded-lg border border-border bg-muted/35 p-2.5 flex flex-col gap-2"
                        >
                          <div className="flex items-center justify-between px-1">
                            <span className="text-xs font-semibold uppercase tracking-wider text-foreground">
                              {stage}
                            </span>
                            <span className="rounded border border-border bg-card px-1.5 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
                              {colRows.length}
                            </span>
                          </div>
                          {colRows.length === 0 ? (
                            <div className="rounded-md border border-border/80 bg-muted/20 py-6 text-center text-xs text-muted-foreground">
                              Empty
                            </div>
                          ) : (
                            colRows.map((rec) => {
                              const owner = getUserById(rec.ownerId);
                              const acc = rec.accountId ? accountMap.get(rec.accountId) : undefined;
                              return (
                                <div
                                  key={rec.id}
                                  className="rounded-lg border border-border bg-card p-3 space-y-2.5"
                                >
                                  <div className="flex items-center justify-between gap-1.5">
                                    <span className="rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[11px] font-mono font-semibold text-muted-foreground tabular-nums">
                                      {rec.priority}
                                    </span>
                                    {canEdit && activeApp.widgets.allowInlineStageUpdate && (
                                      <button
                                        type="button"
                                        onClick={() => updateBaseRecordStage(rec.id, nextStage)}
                                        className="text-xs font-medium text-primary hover:underline cursor-pointer transition-[transform,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97]"
                                      >
                                        Move → {nextStage}
                                      </button>
                                    )}
                                  </div>
                                  <p className="text-sm font-semibold text-foreground leading-snug">
                                    {rec.title}
                                  </p>
                                  {activeApp.widgets.showAccountColumn && acc && (
                                    <div className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-2 py-0.5 text-[11px] text-foreground/85">
                                      <Building2 className="h-3 w-3 text-primary" />
                                      {acc.name}
                                    </div>
                                  )}
                                  <div className="flex items-center justify-between pt-1 border-t border-border/60 text-xs text-muted-foreground">
                                    <span className="inline-flex items-center gap-1.5">
                                      <UserAvatar user={owner} size="xs" />
                                      <span>{owner.name.split(' ')[0]}</span>
                                    </span>
                                    <span className="font-mono tabular-nums">
                                      {rec.budget > 0
                                        ? `$${rec.budget.toLocaleString()}`
                                        : rec.department}
                                    </span>
                                  </div>
                                </div>
                              );
                            })
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Layout 3: KPI Tracker */}
                {activeApp.layout === 'kpi_tracker' && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                      {/* Stage Progress */}
                      <div className="rounded-lg border border-border bg-card p-4 space-y-2.5">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          Stage Distribution
                        </h3>
                        {STAGES.map((st) => {
                          const count = filteredRows.filter((r) => r.stage === st).length;
                          const pct = Math.round((count / Math.max(filteredRows.length, 1)) * 100);
                          return (
                            <div key={st} className="space-y-1">
                              <div className="flex justify-between text-xs">
                                <span className="font-medium text-foreground">{st}</span>
                                <span className="font-mono text-muted-foreground tabular-nums">
                                  {count} ({pct}%)
                                </span>
                              </div>
                              <div className="h-2 rounded-full bg-muted overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-primary transition-[width] duration-300 ease-[cubic-bezier(0.23,1,0.32,1)]"
                                  style={{ width: `${Math.max(4, pct)}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      {/* Department Budget Breakdown */}
                      <div className="rounded-lg border border-border bg-card p-4 space-y-2.5">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          Department Allocation
                        </h3>
                        {Array.from(new Set(filteredRows.map((r) => r.department))).map((dept) => {
                          const deptRows = filteredRows.filter((r) => r.department === dept);
                          const deptBudget = deptRows.reduce((sum, r) => sum + (r.budget || 0), 0);
                          const pct =
                            totalBudget > 0
                              ? Math.round((deptBudget / totalBudget) * 100)
                              : Math.round((deptRows.length / Math.max(filteredRows.length, 1)) * 100);
                          return (
                            <div key={dept} className="space-y-1">
                              <div className="flex justify-between text-xs">
                                <span className="font-medium text-foreground">{dept}</span>
                                <span className="font-mono text-muted-foreground tabular-nums">
                                  {deptBudget > 0
                                    ? `$${deptBudget.toLocaleString()}`
                                    : `${deptRows.length} items`}
                                </span>
                              </div>
                              <div className="h-2 rounded-full bg-muted overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-emerald-500 transition-[width] duration-300 ease-[cubic-bezier(0.23,1,0.32,1)]"
                                  style={{ width: `${Math.max(6, pct)}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Executive Summary Table */}
                    <div className="rounded-lg border border-border bg-card overflow-x-auto">
                      <table className="w-full text-left text-sm min-w-[680px]">
                        <thead>
                          <tr className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground">
                            <th className="py-2.5 px-4 font-medium">Initiative</th>
                            {activeApp.widgets.showAccountColumn && (
                              <th className="py-2.5 px-3 font-medium">Account</th>
                            )}
                            <th className="py-2.5 px-3 font-medium">Department</th>
                            <th className="py-2.5 px-3 font-medium">Budget</th>
                            <th className="py-2.5 px-3 font-medium">Stage</th>
                            <th className="py-2.5 px-3 font-medium">AI Insight</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border/70">
                          {filteredRows.map((rec) => {
                            const acc = rec.accountId ? accountMap.get(rec.accountId) : undefined;
                            return (
                              <tr key={rec.id} className="hover:bg-muted/30 transition-colors">
                                <td className="py-2.5 px-4 font-medium text-foreground">{rec.title}</td>
                                {activeApp.widgets.showAccountColumn && (
                                  <td className="py-2.5 px-3 text-muted-foreground">
                                    {acc ? acc.name : '—'}
                                  </td>
                                )}
                                <td className="py-2.5 px-3 text-muted-foreground">{rec.department}</td>
                                <td className="py-2.5 px-3 font-mono tabular-nums text-foreground">
                                  ${rec.budget.toLocaleString()}
                                </td>
                                <td className="py-2.5 px-3">
                                  {activeApp.widgets.allowInlineStageUpdate ? (
                                    <Select
                                      size="sm"
                                      disabled={!canEdit}
                                      value={rec.stage}
                                      onValueChange={(next) => {
                                        if (!canEdit) return;
                                        updateBaseRecordStage(rec.id, next);
                                      }}
                                      options={STAGE_OPTIONS}
                                      aria-label={`Stage for ${rec.title}`}
                                      className="w-32"
                                    />
                                  ) : (
                                    <span className="text-xs font-medium">{rec.stage}</span>
                                  )}
                                </td>
                                <td className="py-2.5 px-3 max-w-xs">
                                  <p className="text-xs text-muted-foreground truncate">
                                    {rec.aiFilled ? rec.aiFieldSummary : 'Pending AI summary'}
                                  </p>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* Layout 4: Intake Hub (2-column Submit New Request + Live Triage Queue) */}
                {activeApp.layout === 'intake_hub' && (
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                    {activeApp.widgets.showQuickCreate && (
                      <form
                        onSubmit={handleIntakeSubmit}
                        className="lg:col-span-5 rounded-lg border border-border bg-card p-4 space-y-3 self-start"
                      >
                        <div>
                          <h3 className="text-sm font-semibold text-foreground">
                            Submit New Request
                          </h3>
                          <p className="text-xs text-muted-foreground mt-0.5">
                            {canEdit
                              ? `Writes live to ${asset.title} and appears immediately in the triage queue.`
                              : `Read-only preview — submission into ${asset.title} requires Editor access.`}
                          </p>
                        </div>

                        <div>
                          <label className="block text-xs font-medium text-muted-foreground mb-1">
                            Title
                          </label>
                          <input
                            type="text"
                            disabled={!canEdit}
                            value={intakeTitle}
                            onChange={(e) => setIntakeTitle(e.target.value)}
                            placeholder="e.g. Support CSV export in Billing..."
                            className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary disabled:opacity-60"
                          />
                        </div>

                        <div className="grid grid-cols-2 gap-2.5">
                          <div>
                            <label className="block text-xs font-medium text-muted-foreground mb-1">
                              Department
                            </label>
                            <Select
                              disabled={!canEdit}
                              value={intakeDept}
                              onValueChange={setIntakeDept}
                              options={DEPARTMENT_OPTIONS}
                              aria-label="Intake department"
                              className="w-full"
                            />
                          </div>
                          <div>
                            <label className="block text-xs font-medium text-muted-foreground mb-1">
                              Priority
                            </label>
                            <Select
                              disabled={!canEdit}
                              value={intakePriority}
                              onValueChange={setIntakePriority}
                              options={PRIORITY_OPTIONS}
                              aria-label="Intake priority"
                              className="w-full"
                            />
                          </div>
                        </div>

                        {accounts.length > 0 && (
                          <div>
                            <label className="block text-xs font-medium text-muted-foreground mb-1">
                              Account
                            </label>
                            <Select
                              disabled={!canEdit}
                              value={intakeAccountId}
                              onValueChange={setIntakeAccountId}
                              options={accountSelectOptions}
                              aria-label="Intake account"
                              className="w-full"
                            />
                          </div>
                        )}

                        <div>
                          <label className="block text-xs font-medium text-muted-foreground mb-1">
                            Context / Notes
                          </label>
                          <textarea
                            rows={2}
                            disabled={!canEdit}
                            value={intakeNotes}
                            onChange={(e) => setIntakeNotes(e.target.value)}
                            placeholder="Optional context for triage team..."
                            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary resize-none disabled:opacity-60"
                          />
                        </div>

                        <Button
                          type="submit"
                          className="w-full"
                          disabled={!canEdit || !intakeTitle.trim()}
                        >
                          <Send className="h-4 w-4" />
                          Submit to Base
                        </Button>
                      </form>
                    )}

                    <div
                      className={`${
                        activeApp.widgets.showQuickCreate ? 'lg:col-span-7' : 'lg:col-span-12'
                      } rounded-lg border border-border bg-card overflow-hidden`}
                    >
                      <div className="px-4 py-3 border-b border-border flex items-center justify-between">
                        <h3 className="text-sm font-semibold text-foreground">Live Triage Queue</h3>
                        <span className="text-xs font-mono text-muted-foreground tabular-nums">
                          {filteredRows.length} requests
                        </span>
                      </div>
                      <div className="divide-y divide-border/70">
                        {filteredRows.length === 0 ? (
                          <div className="py-10 text-center text-sm text-muted-foreground">
                            No requests match your current filter.
                          </div>
                        ) : (
                          filteredRows.map((rec) => {
                            const acc = rec.accountId ? accountMap.get(rec.accountId) : undefined;
                            return (
                              <div
                                key={rec.id}
                                className="p-3.5 flex flex-wrap items-center justify-between gap-3"
                              >
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-sm font-semibold text-foreground">
                                      {rec.title}
                                    </span>
                                    {activeApp.widgets.showAccountColumn && acc && (
                                      <span className="rounded border border-border bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground">
                                        {acc.name}
                                      </span>
                                    )}
                                  </div>
                                  <p className="text-xs text-muted-foreground truncate">
                                    {rec.department} · {rec.notes}
                                  </p>
                                </div>

                                <div className="flex items-center gap-2 shrink-0">
                                  <Select
                                    size="sm"
                                    disabled={!canEdit}
                                    value={rec.priority}
                                    onValueChange={(next) => {
                                      if (!canEdit) return;
                                      updateBaseRecord(rec.id, { priority: next });
                                    }}
                                    options={PRIORITY_OPTIONS}
                                    aria-label={`Priority for ${rec.title}`}
                                    className="w-28"
                                  />
                                  {activeApp.widgets.allowInlineStageUpdate && (
                                    <Select
                                      size="sm"
                                      disabled={!canEdit}
                                      value={rec.stage}
                                      onValueChange={(next) => {
                                        if (!canEdit) return;
                                        updateBaseRecordStage(rec.id, next);
                                      }}
                                      options={STAGE_OPTIONS}
                                      aria-label={`Stage for ${rec.title}`}
                                      className="w-32"
                                    />
                                  )}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Tab 2: Data Bindings */}
          {artifactTab === 'bindings' && (
            <div className="max-w-4xl mx-auto space-y-4">
              <div className="rounded-lg border border-border bg-card p-4 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-foreground">
                    Relational Data Bindings
                  </h3>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Live bidirectional schema bindings for <span className="font-medium text-foreground">{activeApp.name}</span>.
                  </p>
                </div>
                <span className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  ReBAC Enforced
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                {(
                  [
                    {
                      key: 'initiatives' as const,
                      title: 'Initiatives',
                      count: rows.length,
                      columns: ['id (PK)', 'title', 'accountId (FK)', 'ownerId', 'department', 'stage', 'priority', 'budget'],
                      join: 'initiatives.accountId -> accounts.id',
                    },
                    {
                      key: 'accounts' as const,
                      title: 'Accounts',
                      count: accounts.length,
                      columns: ['id (PK)', 'name', 'segment', 'arr', 'ownerId', 'health', 'region'],
                      join: '1:N -> initiatives.accountId',
                    },
                    {
                      key: 'milestones' as const,
                      title: 'Milestones',
                      count: milestones.length,
                      columns: ['id (PK)', 'recordId (FK)', 'title', 'ownerId', 'dueDate', 'status'],
                      join: 'milestones.recordId -> initiatives.id',
                    },
                  ] as const
                ).map((tbl) => {
                  const isBound = activeApp.sourceTables.includes(tbl.key);
                  return (
                    <div
                      key={tbl.key}
                      className={`rounded-lg border p-4 space-y-3 ${
                        isBound
                          ? 'border-border bg-card'
                          : 'border-border bg-muted/25 opacity-80'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Database className="h-4 w-4 text-primary" />
                          <span className="text-sm font-semibold text-foreground">{tbl.title}</span>
                        </div>
                        <span
                          className={`rounded px-2 py-0.5 text-[11px] font-mono font-semibold ${
                            isBound
                              ? 'border border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                              : 'border border-border bg-muted text-muted-foreground'
                          }`}
                        >
                          {isBound ? 'READ / WRITE' : 'UNBOUND'}
                        </span>
                      </div>

                      <div className="flex items-center justify-between text-xs text-muted-foreground">
                        <span>Live rows</span>
                        <span className="font-mono font-semibold text-foreground tabular-nums">
                          {tbl.count}
                        </span>
                      </div>

                      <div className="space-y-1">
                        <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                          Exposed Columns
                        </p>
                        <div className="flex flex-wrap gap-1">
                          {tbl.columns.map((col) => (
                            <span
                              key={col}
                              className="rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-mono text-foreground/85"
                            >
                              {col}
                            </span>
                          ))}
                        </div>
                      </div>

                      <div className="pt-2 border-t border-border/70">
                        <p className="text-[11px] font-mono text-primary truncate">{tbl.join}</p>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="rounded-lg border border-border bg-card p-4 space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Active Foreign-Key Joins
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs font-mono">
                  <div className="rounded-md border border-border bg-muted/35 px-3 py-2 text-foreground">
                    initiatives.accountId → accounts.id
                  </div>
                  <div className="rounded-md border border-border bg-muted/35 px-3 py-2 text-foreground">
                    milestones.recordId → initiatives.id
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Tab 3: Code */}
          {artifactTab === 'code' && (
            <div className="max-w-4xl mx-auto rounded-lg border border-border bg-card overflow-hidden">
              <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Code2 className="h-4 w-4 text-primary" />
                  <span className="text-sm font-semibold text-foreground">
                    Generated Artifact Source (@achilles/base-sdk)
                  </span>
                </div>
                <Button variant="outline" size="sm" onClick={handleCopyCode}>
                  <Copy className="h-3.5 w-3.5" />
                  Copy Code
                </Button>
              </div>
              <pre className="p-4 overflow-x-auto text-xs font-mono leading-relaxed text-foreground bg-muted/25">
                <code>{generatedCode}</code>
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
