import React, { useMemo, useState } from 'react';
import NumberFlow from '@number-flow/react';
import { Menu } from '@base-ui/react/menu';
import { Popover } from '@base-ui/react/popover';
import { Drawer } from 'vaul';
import {
  ArrowRight,
  BarChart3,
  Building2,
  Check,
  ChevronDown,
  ClipboardList,
  Database,
  Flag,
  GitFork,
  Globe,
  Info,
  Kanban,
  Layers,
  Lock,
  MoreHorizontal,
  Plus,
  Share2,
  Sparkles,
  Star,
  Table2,
  X,
  Zap,
} from 'lucide-react';
import { useAchilles } from '../../../store/AchillesContext';
import { canEditAsset, canShareAsset } from '../../../lib/permissions';
import type {
  BaseAccount,
  BaseMilestone,
  BaseStage,
  WorkspaceAsset,
} from '../../../types/achilles';
import { AssetIcon } from '../../../components/ui/AssetBadge';
import { Button } from '../../../components/ui/button';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { Select, type SelectOption } from '../../../components/ui/select';
import { Tooltip } from '../../../components/ui/tooltip';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import { BaseAppStudio } from './BaseAppStudio';
import { BaseAutomationsView } from './BaseAutomationsView';
import { BaseCustomTableGrid } from './BaseCustomTableGrid';
import { BaseGridView, type BaseTableKey } from './BaseGridView';

const STAGES: BaseStage[] = ['Backlog', 'In Progress', 'Review', 'Done'];
const STAGE_OPTIONS: SelectOption<BaseStage>[] = STAGES.map((st) => ({
  value: st,
  label: st,
}));

const PRIMARY_VIEWS = [
  { id: 'table', label: 'Table', Icon: Table2 },
  { id: 'board', label: 'Board', Icon: Kanban },
  { id: 'dashboard', label: 'Dashboard', Icon: BarChart3 },
] as const;

const SECONDARY_VIEWS = [
  { id: 'schema', label: 'Schema', Icon: GitFork },
  { id: 'automations', label: 'Automations', Icon: Zap },
  { id: 'apps', label: 'Apps', Icon: Layers },
] as const;

function nextMilestoneStatus(status: BaseMilestone['status']): BaseMilestone['status'] {
  if (status === 'Planned') return 'In Progress';
  if (status === 'In Progress') return 'Completed';
  return 'Planned';
}

function milestoneStatusClass(status: BaseMilestone['status']): string {
  if (status === 'Completed') {
    return 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
  }
  if (status === 'In Progress') {
    return 'border-primary/30 bg-primary/10 text-primary';
  }
  return 'border-border bg-muted/60 text-muted-foreground';
}

export const BaseView: React.FC<{ asset: WorkspaceAsset; canEdit?: boolean }> = ({
  asset,
  canEdit,
}) => {
  const {
    currentUser,
    spaces,
    teams,
    toggleStarAsset,
    setShareModalAssetId,
    baseRecords,
    baseAccounts,
    baseMilestones,
    baseCustomFields,
    baseCustomTables,
    activeBaseTableId,
    setActiveBaseTableId,
    activeBaseViewMode,
    setActiveBaseViewMode,
    baseApps,
    updateBaseRecord,
    updateBaseRecordStage,
    updateBaseRecordCustomField,
    runAiFillOnBase,
    addBaseRecord,
    updateBaseMilestoneStatus,
    createWorkspaceAsset,
    showToast,
    getUserById,
  } = useAchilles();

  const resolvedCanEdit = canEdit ?? canEditAsset(currentUser, asset, spaces, teams);
  const view = activeBaseViewMode;
  const setView = setActiveBaseViewMode;
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(null);

  // Add Row (Board view)
  const [addingItem, setAddingItem] = useState(false);
  const [newRowTitle, setNewRowTitle] = useState('');
  const [newRowDept, setNewRowDept] = useState('Product');
  const [newRowAccountId, setNewRowAccountId] = useState<string>('__none__');

  const tableId = asset.id;
  const rows = useMemo(
    () => baseRecords.filter((r) => r.tableId === tableId),
    [baseRecords, tableId]
  );
  const accounts = useMemo(
    () => baseAccounts.filter((a) => a.baseAssetId === tableId),
    [baseAccounts, tableId]
  );
  const milestones = useMemo(
    () => baseMilestones.filter((m) => m.baseAssetId === tableId),
    [baseMilestones, tableId]
  );
  const customFields = useMemo(
    () => baseCustomFields.filter((f) => f.baseAssetId === tableId),
    [baseCustomFields, tableId]
  );
  const customTables = useMemo(
    () => baseCustomTables.filter((t) => t.baseAssetId === tableId),
    [baseCustomTables, tableId]
  );
  const apps = useMemo(
    () => baseApps.filter((a) => a.baseAssetId === tableId),
    [baseApps, tableId]
  );

  const activeCustomTable = useMemo(
    () => customTables.find((t) => t.id === activeBaseTableId) ?? null,
    [customTables, activeBaseTableId]
  );

  const coreActiveTable: BaseTableKey =
    activeBaseTableId === 'accounts' || activeBaseTableId === 'milestones'
      ? activeBaseTableId
      : 'initiatives';

  const selectedRecord = useMemo(
    () => (selectedRecordId ? rows.find((r) => r.id === selectedRecordId) ?? null : null),
    [rows, selectedRecordId]
  );

  const accountMap = useMemo(() => {
    const map = new Map<string, BaseAccount>();
    for (const acc of accounts) {
      map.set(acc.id, acc);
    }
    return map;
  }, [accounts]);

  const accountSelectOptions = useMemo<SelectOption[]>(
    () => [
      { value: '__none__', label: 'Unassigned' },
      ...accounts.map((a) => ({ value: a.id, label: a.name })),
    ],
    [accounts]
  );

  const unfilledCount = rows.filter((r) => !r.aiFilled).length;
  const doneCount = rows.filter((r) => r.stage === 'Done').length;
  const p0Count = rows.filter((r) => r.priority === 'P0').length;
  const enrichedCount = rows.filter((r) => r.aiFilled).length;
  const totalBudget = rows.reduce((sum, r) => sum + (r.budget || 0), 0);
  const activeSecondaryView = SECONDARY_VIEWS.find((v) => v.id === view) ?? null;

  const handleAddRow = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRowTitle.trim()) return;
    addBaseRecord(tableId, newRowTitle.trim(), newRowDept.trim() || 'Product', {
      accountId: newRowAccountId !== '__none__' ? newRowAccountId : undefined,
    });
    setNewRowTitle('');
    setNewRowAccountId('__none__');
    setAddingItem(false);
  };

  const handleSwitchTable = (tbl: BaseTableKey) => {
    setActiveBaseTableId(tbl);
    setView('table');
    setAddingItem(false);
  };

  return (
    <div className="flex-1 flex flex-col bg-background overflow-hidden relative">
      {/* Bar 1 (h-14): Unified Base Asset & Mode Header */}
      <div className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
        {/* Left: Icon + Crisp Title + Info Progressive Disclosure */}
        <div className="flex items-center gap-2.5 min-w-0">
          <AssetIcon type="base" size="sm" />
          <h1 className="text-[15px] font-semibold leading-tight tracking-[-0.015em] text-foreground truncate">
            {asset.title}
          </h1>
          {!resolvedCanEdit && (
            <span className="rounded-md border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground shrink-0">
              Read-only
            </span>
          )}
          {asset.aiExcluded && (
            <Tooltip content="Confidential — excluded from AI indexing">
              <span className="inline-flex items-center justify-center rounded border border-amber-500/25 bg-amber-500/10 p-1 text-amber-600 dark:text-amber-300 shrink-0">
                <Lock className="h-3 w-3" />
              </span>
            </Tooltip>
          )}

          {/* Progressive Disclosure Info Popover */}
          <Popover.Root>
            <Popover.Trigger
              openOnHover
              delay={200}
              closeDelay={120}
              aria-label="Base details and stats"
              className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-muted/80 hover:text-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer shrink-0"
            >
              <Info className="h-3.5 w-3.5" />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner sideOffset={6} align="start" className="z-50">
                <Popover.Popup className="w-72 rounded-lg border border-border bg-popover p-3.5 text-popover-foreground shadow-lg outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:scale-[0.96] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.96] data-[ending-style]:opacity-0 space-y-3">
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-foreground truncate">
                        {asset.title}
                      </span>
                      {asset.aiExcluded && (
                        <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300 shrink-0">
                          <Lock className="h-2.5 w-2.5" /> Confidential
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-muted-foreground truncate">
                      {asset.folder}
                    </p>
                    <p className="text-[11px] text-muted-foreground tabular-nums">
                      Updated {asset.updatedAt}
                      {asset.linkAccess === 'guest' ? ' · Public guest link' : ''}
                    </p>
                  </div>

                  <div className="border-t border-border pt-2.5 grid grid-cols-2 gap-2 text-xs">
                    <div className="rounded-md bg-muted/50 px-2.5 py-1.5">
                      <p className="text-[10px] text-muted-foreground">Initiatives</p>
                      <p className="font-mono font-semibold text-foreground tabular-nums">
                        {rows.length}
                      </p>
                    </div>
                    <div className="rounded-md bg-muted/50 px-2.5 py-1.5">
                      <p className="text-[10px] text-muted-foreground">Accounts</p>
                      <p className="font-mono font-semibold text-foreground tabular-nums">
                        {accounts.length}
                      </p>
                    </div>
                    <div className="rounded-md bg-muted/50 px-2.5 py-1.5">
                      <p className="text-[10px] text-muted-foreground">Milestones</p>
                      <p className="font-mono font-semibold text-foreground tabular-nums">
                        {milestones.length}
                      </p>
                    </div>
                    <div className="rounded-md bg-muted/50 px-2.5 py-1.5">
                      <p className="text-[10px] text-muted-foreground">Tables & Apps</p>
                      <p className="font-mono font-semibold text-foreground tabular-nums">
                        {3 + customTables.length} · {apps.length}
                      </p>
                    </div>
                  </div>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        </div>

        {/* Right: Unified View Switcher (Table, Board, Dashboard) + More ▾ | Tools ▾, Star, Share */}
        <div className="flex items-center gap-2 shrink-0">
          <SegmentedControl<typeof view>
            size="md"
            value={view}
            onValueChange={(next) => {
              setView(next);
              if (next !== 'board') setAddingItem(false);
            }}
            ariaLabel="Base view"
            options={[
              ...PRIMARY_VIEWS.map(({ id, label, Icon }) => ({
                value: id,
                label,
                icon: <Icon className="h-4 w-4" />,
              })),
              ...(activeSecondaryView
                ? [
                    {
                      value: activeSecondaryView.id,
                      label: activeSecondaryView.label,
                      icon: <activeSecondaryView.Icon className="h-4 w-4" />,
                      count:
                        activeSecondaryView.id === 'apps' && apps.length > 0
                          ? apps.length
                          : undefined,
                    },
                  ]
                : []),
            ]}
          />

          <Menu.Root>
            <Menu.Trigger
              aria-label="More Base views"
              className={`inline-flex items-center gap-1.5 h-9 rounded-md border px-2.5 text-sm font-medium select-none cursor-pointer transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] ${
                activeSecondaryView
                  ? 'border-primary/30 bg-primary/8 text-primary'
                  : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              <span>More</span>
              {apps.length > 0 && !activeSecondaryView && (
                <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-mono tabular-nums text-muted-foreground">
                  {apps.length}
                </span>
              )}
              <ChevronDown className="h-3.5 w-3.5 opacity-75" />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner sideOffset={6} align="end" className="z-50">
                <Menu.Popup className="w-48 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:scale-[0.96] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.96] data-[ending-style]:opacity-0">
                  {SECONDARY_VIEWS.map(({ id, label, Icon }) => {
                    const isActive = view === id;
                    return (
                      <Menu.Item
                        key={id}
                        onClick={() => {
                          setView(id);
                          setAddingItem(false);
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-xs font-medium text-foreground outline-none cursor-pointer data-[highlighted]:bg-accent"
                      >
                        <span className="inline-flex items-center gap-2">
                          <Icon className={`h-3.5 w-3.5 ${isActive ? 'text-primary' : 'text-muted-foreground'}`} />
                          <span>{label}</span>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          {id === 'apps' && apps.length > 0 && (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-mono tabular-nums text-muted-foreground">
                              {apps.length}
                            </span>
                          )}
                          {isActive && <Check className="h-3.5 w-3.5 text-primary" />}
                        </span>
                      </Menu.Item>
                    );
                  })}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>

          <span aria-hidden="true" className="h-5 w-px bg-border shrink-0 hidden sm:block" />

          {view === 'board' && resolvedCanEdit && (
            <Button
              variant="outline"
              size="md"
              onClick={() => setAddingItem((v) => !v)}
            >
              <Plus className="h-4 w-4" />
              Add Row
            </Button>
          )}

          <Menu.Root>
            <Menu.Trigger
              aria-label="Base tools"
              className="inline-flex items-center justify-center gap-1.5 h-9 rounded-md border border-border bg-background px-2.5 text-sm font-medium text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer select-none transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97]"
            >
              <MoreHorizontal className="h-4 w-4" />
              <span className="hidden lg:inline">Tools</span>
              <ChevronDown className="h-3.5 w-3.5 opacity-75 hidden lg:inline" />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner sideOffset={6} align="end" className="z-50">
                <Menu.Popup className="w-56 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:scale-[0.96] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.96] data-[ending-style]:opacity-0">
                  {resolvedCanEdit && (
                    <>
                      <Menu.Item
                        disabled={unfilledCount === 0}
                        onClick={() => {
                          if (unfilledCount > 0) runAiFillOnBase(tableId);
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-xs font-medium text-foreground outline-none cursor-pointer data-[highlighted]:bg-accent data-[disabled]:opacity-60 data-[disabled]:cursor-default"
                      >
                        <span className="inline-flex items-center gap-2">
                          {unfilledCount === 0 ? (
                            <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                          ) : (
                            <Sparkles className="h-3.5 w-3.5 text-primary" />
                          )}
                          <span>
                            {unfilledCount === 0 ? 'All Records Summarized' : 'AI Summarize Records'}
                          </span>
                        </span>
                        {unfilledCount > 0 && (
                          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-mono tabular-nums text-primary">
                            {unfilledCount}
                          </span>
                        )}
                      </Menu.Item>
                      <Menu.Item
                        onClick={() => {
                          createWorkspaceAsset('form', `${asset.title} Intake Form`, {
                            backingBaseId: asset.id,
                            skipToast: true,
                          });
                          showToast(
                            `Intake Form generated & linked to ${asset.title}`,
                            'Submissions write directly into this Base.',
                            'success'
                          );
                        }}
                        className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-xs font-medium text-foreground outline-none cursor-pointer data-[highlighted]:bg-accent"
                      >
                        <ClipboardList className="h-3.5 w-3.5 text-primary" />
                        <span>Generate Linked Form</span>
                      </Menu.Item>
                      <Menu.Separator className="my-1 h-px bg-border" />
                    </>
                  )}
                  <Menu.Item
                    onClick={() => {
                      setView('apps');
                      setAddingItem(false);
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-xs font-medium text-foreground outline-none cursor-pointer data-[highlighted]:bg-accent"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Layers className="h-3.5 w-3.5 text-primary" />
                      <span>{resolvedCanEdit ? 'Build App' : 'View Apps'}</span>
                    </span>
                    {apps.length > 0 && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-mono tabular-nums text-muted-foreground">
                        {apps.length}
                      </span>
                    )}
                  </Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>

          <Tooltip content={asset.starred ? 'Unstar Base' : 'Star Base'}>
            <Button
              variant="outline"
              size="icon"
              onClick={() => toggleStarAsset(asset.id)}
              aria-label={asset.starred ? 'Unstar Base' : 'Star Base'}
            >
              <Star
                className={`h-4 w-4 ${
                  asset.starred ? 'text-amber-400 fill-amber-400' : 'text-muted-foreground'
                }`}
              />
            </Button>
          </Tooltip>

          {canShareAsset(currentUser, asset, spaces, teams) && (
            <Button
              variant="default"
              size="md"
              onClick={() => setShareModalAssetId(asset.id)}
            >
              <Share2 className="h-4 w-4" />
              <span className="hidden sm:inline">Share</span>
              {asset.linkAccess === 'guest' && <Globe className="h-3.5 w-3.5 opacity-85" />}
            </Button>
          )}
        </div>
      </div>

      {/* Inline Add Bar — Board View */}
      {addingItem && view === 'board' && resolvedCanEdit && (
        <form
          onSubmit={handleAddRow}
          className="px-6 py-2.5 border-b border-border bg-muted/30 flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0"
        >
          <input
            type="text"
            autoFocus
            value={newRowTitle}
            onChange={(e) => setNewRowTitle(e.target.value)}
            placeholder="Initiative title..."
            className="flex-1 min-w-[200px] h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
          />
          <input
            type="text"
            value={newRowDept}
            onChange={(e) => setNewRowDept(e.target.value)}
            placeholder="Department"
            className="w-36 h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
          />
          {accounts.length > 0 && (
            <Select
              value={newRowAccountId}
              onValueChange={setNewRowAccountId}
              options={accountSelectOptions}
              aria-label="Link Account"
              className="w-44"
            />
          )}
          <Button type="submit" size="sm" disabled={!newRowTitle.trim()}>
            Save Row
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setAddingItem(false);
              setNewRowTitle('');
            }}
          >
            Cancel
          </Button>
        </form>
      )}

      {/* View Content */}
      {view === 'apps' ? (
        <BaseAppStudio asset={asset} canEdit={resolvedCanEdit} />
      ) : view === 'table' ? (
        activeCustomTable ? (
          <BaseCustomTableGrid table={activeCustomTable} canEdit={resolvedCanEdit} />
        ) : (
          <BaseGridView
            asset={asset}
            canEdit={resolvedCanEdit}
            activeTable={coreActiveTable}
            rows={rows}
            accounts={accounts}
            milestones={milestones}
            onOpenRecordDrawer={(id) => setSelectedRecordId(id)}
          />
        )
      ) : (
        <div className="flex-1 overflow-auto p-6 pb-24">

          {/* BOARD VIEW */}
          {view === 'board' && (
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3.5">
              {STAGES.map((stage) => {
                const colRows = rows.filter((r) => r.stage === stage);
                return (
                  <div
                    key={stage}
                    className="rounded-lg border border-border bg-muted/35 p-3 flex flex-col gap-2.5"
                  >
                    <div className="flex items-center justify-between px-1">
                      <span className="text-sm font-semibold text-foreground">{stage}</span>
                      <span className="rounded-md border border-border bg-card px-2 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
                        {colRows.length}
                      </span>
                    </div>
                    {colRows.map((rec) => {
                      const owner = getUserById(rec.ownerId);
                      const acc = rec.accountId ? accountMap.get(rec.accountId) : undefined;
                      const msCount = milestones.filter((m) => m.recordId === rec.id).length;
                      const nextStage = STAGES[(STAGES.indexOf(stage) + 1) % STAGES.length];
                      return (
                        <div
                          key={rec.id}
                          onClick={() => setSelectedRecordId(rec.id)}
                          className="group rounded-lg border border-border bg-card p-3.5 hover:border-primary/45 transition-[border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer space-y-2.5"
                        >
                          <div className="flex items-center justify-between">
                            <span className="rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-mono font-semibold text-muted-foreground tabular-nums">
                              {rec.priority}
                            </span>
                            {resolvedCanEdit && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  updateBaseRecordStage(rec.id, nextStage);
                                }}
                                className="text-xs font-medium text-primary opacity-0 group-hover:opacity-100 focus-within:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 hover:underline transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
                              >
                                Move → {nextStage}
                              </button>
                            )}
                          </div>
                          <p className="text-sm font-semibold text-foreground leading-snug">
                            {rec.title}
                          </p>
                          {(acc || msCount > 0) && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {acc && (
                                <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[11px] text-foreground/85">
                                  <Building2 className="h-3 w-3 text-primary" />
                                  {acc.name}
                                </span>
                              )}
                              {msCount > 0 && (
                                <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[11px] font-mono tabular-nums text-muted-foreground">
                                  <Flag className="h-3 w-3" />
                                  {msCount}
                                </span>
                              )}
                            </div>
                          )}
                          <div className="flex items-center justify-between pt-1">
                            <UserAvatar user={owner} size="xs" />
                            <span className="text-xs text-muted-foreground tabular-nums">
                              {rec.targetDate}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}

          {/* DASHBOARD VIEW */}
          {view === 'dashboard' && (
            <div className="max-w-5xl mx-auto space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="rounded-lg border border-border bg-card p-4">
                  <p className="text-xs text-muted-foreground">Total Initiatives</p>
                  <p className="text-2xl font-bold font-mono text-foreground mt-1 tabular-nums">
                    <NumberFlow value={rows.length} />
                  </p>
                </div>
                <div className="rounded-lg border border-border bg-card p-4">
                  <p className="text-xs text-muted-foreground">Done</p>
                  <p className="text-2xl font-bold font-mono text-foreground mt-1 tabular-nums">
                    <NumberFlow value={doneCount} />
                  </p>
                </div>
                <div className="rounded-lg border border-border bg-card p-4">
                  <p className="text-xs text-muted-foreground">Linked Accounts</p>
                  <p className="text-2xl font-bold font-mono text-foreground mt-1 tabular-nums">
                    <NumberFlow value={accounts.length} />
                    <span className="text-xs font-normal text-muted-foreground ml-1.5">
                      · {p0Count} P0
                    </span>
                  </p>
                </div>
                <div className="rounded-lg border border-border bg-card p-4">
                  <p className="text-xs text-muted-foreground">Total Budget / AI</p>
                  <p className="text-2xl font-bold font-mono text-foreground mt-1 tabular-nums">
                    $<NumberFlow value={totalBudget} />
                    <span className="text-xs font-normal text-muted-foreground ml-1.5">
                      ({enrichedCount}/{rows.length})
                    </span>
                  </p>
                </div>
              </div>

              <div className="rounded-lg border border-border bg-card p-5 space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Rows by Stage
                </h3>
                {STAGES.map((st) => {
                  const count = rows.filter((r) => r.stage === st).length;
                  return (
                    <div key={st} className="space-y-1">
                      <div className="flex justify-between text-sm">
                        <span className="font-medium text-foreground">{st}</span>
                        <span className="font-mono text-muted-foreground tabular-nums">
                          <NumberFlow value={count} />
                        </span>
                      </div>
                      <div className="h-2 rounded-full bg-muted overflow-hidden">
                        <div
                          className="h-full rounded-full bg-primary transition-[width] duration-300 ease-[cubic-bezier(0.23,1,0.32,1)]"
                          style={{
                            width: `${Math.max(8, (count / Math.max(rows.length, 1)) * 100)}%`,
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* SCHEMA VIEW (Visual Relational ER Diagram) */}
          {view === 'schema' && (
            <div className="max-w-6xl mx-auto space-y-5">
              <div className="rounded-lg border border-border bg-card p-4 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <GitFork className="h-4 w-4 text-primary" />
                    <h2 className="text-sm font-semibold text-foreground">
                      Relational Base Schema ({asset.title})
                    </h2>
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Multi-table PostgreSQL schema with live Foreign Key joins, Rollup aggregations, and AI Fields.
                  </p>
                </div>
                <Button size="sm" onClick={() => setView('apps')}>
                  <Sparkles className="h-4 w-4" />
                  Open App Studio
                </Button>
              </div>

              {/* 3-Card ER Diagram */}
              <div className="grid grid-cols-1 lg:grid-cols-[1fr_auto_1fr_auto_1fr] items-stretch gap-3">
                {/* Table 1: Accounts */}
                <div className="rounded-xl border border-border bg-card overflow-hidden flex flex-col">
                  <div className="px-4 py-3 border-b border-border bg-muted/40 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Building2 className="h-4 w-4 text-primary" />
                      <span className="text-sm font-semibold text-foreground">Accounts</span>
                    </div>
                    <span className="rounded border border-border bg-background px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground">
                      {accounts.length} rows
                    </span>
                  </div>
                  <div className="p-3 divide-y divide-border/60 flex-1 text-xs">
                    {[
                      { name: 'id', type: 'PK', badgeClass: 'border-primary/30 bg-primary/10 text-primary' },
                      { name: 'name', type: 'Text', badgeClass: 'border-border bg-muted/60 text-muted-foreground' },
                      { name: 'segment', type: 'Select', badgeClass: 'border-border bg-muted/60 text-muted-foreground' },
                      { name: 'arr', type: 'Currency', badgeClass: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' },
                      { name: 'ownerId', type: 'Person', badgeClass: 'border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300' },
                      { name: 'health', type: 'Select', badgeClass: 'border-border bg-muted/60 text-muted-foreground' },
                      { name: 'region', type: 'Text', badgeClass: 'border-border bg-muted/60 text-muted-foreground' },
                      { name: 'initiatives_count', type: 'Rollup', badgeClass: 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300' },
                      { name: 'linked_budget', type: 'Rollup', badgeClass: 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300' },
                    ].map((field) => (
                      <div key={field.name} className="py-1.5 flex items-center justify-between gap-2">
                        <span className="font-mono text-foreground">{field.name}</span>
                        <span className={`rounded border px-1.5 py-0.5 text-[11px] font-mono ${field.badgeClass}`}>
                          {field.type}
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="px-4 py-2.5 border-t border-border bg-muted/20">
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full"
                      onClick={() => handleSwitchTable('accounts')}
                    >
                      Open Accounts
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                {/* Connector 1 : N */}
                <div className="flex lg:flex-col items-center justify-center gap-1 py-1 lg:py-0 text-xs font-mono text-muted-foreground">
                  <span className="rounded-md border border-border bg-card px-2 py-1 text-foreground font-semibold">
                    1 : N
                  </span>
                  <span className="text-[11px] whitespace-nowrap">accountId</span>
                </div>

                {/* Table 2: Initiatives */}
                <div className="rounded-xl border border-primary/35 bg-card overflow-hidden flex flex-col">
                  <div className="px-4 py-3 border-b border-border bg-primary/[0.05] flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Database className="h-4 w-4 text-primary" />
                      <span className="text-sm font-semibold text-foreground">Initiatives</span>
                    </div>
                    <span className="rounded border border-border bg-background px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground">
                      {rows.length} rows
                    </span>
                  </div>
                  <div className="p-3 divide-y divide-border/60 flex-1 text-xs">
                    {[
                      { name: 'id', type: 'PK', badgeClass: 'border-primary/30 bg-primary/10 text-primary' },
                      { name: 'title', type: 'Text', badgeClass: 'border-border bg-muted/60 text-muted-foreground' },
                      { name: 'accountId', type: 'FK → Accounts', badgeClass: 'border-primary/30 bg-primary/10 text-primary' },
                      { name: 'ownerId', type: 'Person', badgeClass: 'border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300' },
                      { name: 'department', type: 'Text', badgeClass: 'border-border bg-muted/60 text-muted-foreground' },
                      { name: 'stage', type: 'Select', badgeClass: 'border-border bg-muted/60 text-muted-foreground' },
                      { name: 'priority', type: 'Select', badgeClass: 'border-border bg-muted/60 text-muted-foreground' },
                      { name: 'budget', type: 'Currency', badgeClass: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' },
                      { name: 'targetDate', type: 'Date', badgeClass: 'border-border bg-muted/60 text-muted-foreground' },
                      { name: 'milestones', type: 'Rollup', badgeClass: 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300' },
                      { name: 'aiFieldSummary', type: 'AI Field', badgeClass: 'border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300' },
                      ...customFields.map((cf) => ({
                        name: cf.name,
                        type: cf.type === 'number' ? 'Number' : cf.type === 'select' ? 'Select' : 'Text',
                        badgeClass: 'border-primary/25 bg-primary/10 text-primary',
                      })),
                    ].map((field) => (
                      <div key={field.name} className="py-1.5 flex items-center justify-between gap-2">
                        <span className="font-mono text-foreground">{field.name}</span>
                        <span className={`rounded border px-1.5 py-0.5 text-[11px] font-mono ${field.badgeClass}`}>
                          {field.type}
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="px-4 py-2.5 border-t border-border bg-muted/20">
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full"
                      onClick={() => handleSwitchTable('initiatives')}
                    >
                      Open Initiatives
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                {/* Connector 1 : N */}
                <div className="flex lg:flex-col items-center justify-center gap-1 py-1 lg:py-0 text-xs font-mono text-muted-foreground">
                  <span className="rounded-md border border-border bg-card px-2 py-1 text-foreground font-semibold">
                    1 : N
                  </span>
                  <span className="text-[11px] whitespace-nowrap">recordId</span>
                </div>

                {/* Table 3: Milestones */}
                <div className="rounded-xl border border-border bg-card overflow-hidden flex flex-col">
                  <div className="px-4 py-3 border-b border-border bg-muted/40 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Flag className="h-4 w-4 text-primary" />
                      <span className="text-sm font-semibold text-foreground">Milestones</span>
                    </div>
                    <span className="rounded border border-border bg-background px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground">
                      {milestones.length} rows
                    </span>
                  </div>
                  <div className="p-3 divide-y divide-border/60 flex-1 text-xs">
                    {[
                      { name: 'id', type: 'PK', badgeClass: 'border-primary/30 bg-primary/10 text-primary' },
                      { name: 'recordId', type: 'FK → Initiatives', badgeClass: 'border-primary/30 bg-primary/10 text-primary' },
                      { name: 'title', type: 'Text', badgeClass: 'border-border bg-muted/60 text-muted-foreground' },
                      { name: 'ownerId', type: 'Person', badgeClass: 'border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300' },
                      { name: 'dueDate', type: 'Date', badgeClass: 'border-border bg-muted/60 text-muted-foreground' },
                      { name: 'status', type: 'Select', badgeClass: 'border-border bg-muted/60 text-muted-foreground' },
                    ].map((field) => (
                      <div key={field.name} className="py-1.5 flex items-center justify-between gap-2">
                        <span className="font-mono text-foreground">{field.name}</span>
                        <span className={`rounded border px-1.5 py-0.5 text-[11px] font-mono ${field.badgeClass}`}>
                          {field.type}
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="px-4 py-2.5 border-t border-border bg-muted/20">
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full"
                      onClick={() => handleSwitchTable('milestones')}
                    >
                      Open Milestones
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* AUTOMATIONS VIEW */}
          {view === 'automations' && (
            <BaseAutomationsView asset={asset} canEdit={resolvedCanEdit} />
          )}
        </div>
      )}

      {/* Vaul Slide-Over Record Details Drawer */}
      <Drawer.Root
        direction="right"
        open={Boolean(selectedRecord)}
        onOpenChange={(open) => {
          if (!open) setSelectedRecordId(null);
        }}
      >
        <Drawer.Portal>
          <Drawer.Overlay className="fixed inset-0 z-40 bg-black/40 backdrop-blur-[1.5px]" />
          <Drawer.Content className="fixed inset-y-0 right-0 z-50 w-full max-w-md border-l border-border bg-card text-foreground shadow-xl flex flex-col outline-none">
            {selectedRecord && (
              <>
                <div className="px-5 py-3.5 border-b border-border flex items-center justify-between gap-2">
                  <div>
                    <span className="text-xs font-mono font-semibold text-primary tabular-nums">
                      ROW · {selectedRecord.id.toUpperCase()}
                    </span>
                    <Drawer.Title className="text-base font-semibold text-foreground mt-0.5">
                      {selectedRecord.title}
                    </Drawer.Title>
                    <Drawer.Description className="sr-only">
                      Record details for {selectedRecord.title}
                    </Drawer.Description>
                  </div>
                  <Drawer.Close asChild>
                    <Button variant="ghost" size="icon" aria-label="Close record details">
                      <X className="h-4 w-4" />
                    </Button>
                  </Drawer.Close>
                </div>

                <div className="flex-1 p-5 pb-8 space-y-4 overflow-y-auto text-sm">
                  <div className="grid grid-cols-2 gap-3">
                    <div className="rounded-md border border-border bg-muted/35 p-3">
                      <p className="text-xs text-muted-foreground font-medium">Department</p>
                      <p className="font-semibold text-foreground mt-0.5">
                        {selectedRecord.department}
                      </p>
                    </div>
                    <div className="rounded-md border border-border bg-muted/35 p-3">
                      <p className="text-xs text-muted-foreground font-medium">Target Date</p>
                      <p className="font-mono font-semibold text-foreground mt-0.5 tabular-nums">
                        {selectedRecord.targetDate}
                      </p>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="rounded-md border border-border bg-muted/35 p-3 space-y-1.5">
                      <p className="text-xs text-muted-foreground font-medium">Stage</p>
                      <Select
                        size="sm"
                        disabled={!resolvedCanEdit}
                        value={selectedRecord.stage}
                        onValueChange={(next) => {
                          if (!resolvedCanEdit) return;
                          updateBaseRecordStage(selectedRecord.id, next);
                        }}
                        options={STAGE_OPTIONS}
                        aria-label="Edit stage"
                        className="w-full"
                      />
                    </div>
                    <div className="rounded-md border border-border bg-muted/35 p-3 space-y-1.5">
                      <p className="text-xs text-muted-foreground font-medium">Linked Account</p>
                      <Select
                        size="sm"
                        disabled={!resolvedCanEdit}
                        value={selectedRecord.accountId ?? '__none__'}
                        onValueChange={(next) => {
                          if (!resolvedCanEdit) return;
                          updateBaseRecord(selectedRecord.id, {
                            accountId: next === '__none__' ? undefined : next,
                          });
                        }}
                        options={accountSelectOptions}
                        aria-label="Edit linked account"
                        className="w-full"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="rounded-md border border-border bg-muted/35 p-3">
                      <p className="text-xs text-muted-foreground font-medium">Priority</p>
                      <p className="font-mono font-semibold text-foreground mt-0.5 tabular-nums">
                        {selectedRecord.priority}
                      </p>
                    </div>
                    <div className="rounded-md border border-border bg-muted/35 p-3 space-y-1">
                      <label className="block text-xs text-muted-foreground font-medium">
                        Budget (USD)
                      </label>
                      <input
                        type="number"
                        readOnly={!resolvedCanEdit}
                        value={selectedRecord.budget}
                        onChange={(e) => {
                          if (!resolvedCanEdit) return;
                          const val = Number(e.target.value);
                          updateBaseRecord(selectedRecord.id, {
                            budget: Number.isFinite(val) && val >= 0 ? val : 0,
                          });
                        }}
                        className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-sm font-mono tabular-nums text-foreground focus:outline-none focus:border-primary read-only:opacity-80"
                      />
                    </div>
                  </div>

                  {/* Linked Milestones */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        Linked Milestones
                      </p>
                      <span className="text-xs font-mono text-muted-foreground tabular-nums">
                        {milestones.filter((m) => m.recordId === selectedRecord.id).length}
                      </span>
                    </div>
                    {milestones.filter((m) => m.recordId === selectedRecord.id).length === 0 ? (
                      <p className="text-xs text-muted-foreground rounded-md border border-border bg-muted/25 p-3">
                        No milestones linked yet. Add one from the Milestones table.
                      </p>
                    ) : (
                      <div className="space-y-1.5">
                        {milestones
                          .filter((m) => m.recordId === selectedRecord.id)
                          .map((ms) => (
                            <div
                              key={ms.id}
                              className="rounded-md border border-border bg-background px-3 py-2 flex items-center justify-between gap-2"
                            >
                              <div className="min-w-0">
                                <p className="text-sm font-medium text-foreground truncate">
                                  {ms.title}
                                </p>
                                <p className="text-xs font-mono text-muted-foreground tabular-nums">
                                  Due {ms.dueDate}
                                </p>
                              </div>
                              {resolvedCanEdit ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    updateBaseMilestoneStatus(ms.id, nextMilestoneStatus(ms.status))
                                  }
                                  className={`rounded border px-2 py-0.5 text-xs font-medium transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer shrink-0 ${milestoneStatusClass(
                                    ms.status
                                  )}`}
                                  title="Click to cycle status"
                                >
                                  {ms.status}
                                </button>
                              ) : (
                                <span
                                  className={`rounded border px-2 py-0.5 text-xs font-medium shrink-0 ${milestoneStatusClass(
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

                  {/* Custom Fields */}
                  {customFields.length > 0 && (
                    <div className="space-y-2">
                      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        Custom Fields
                      </p>
                      <div className="grid grid-cols-2 gap-3">
                        {customFields.map((cf) => {
                          const val = selectedRecord.customFields?.[cf.id] ?? '';
                          return (
                            <div
                              key={cf.id}
                              className="rounded-md border border-border bg-muted/35 p-3 space-y-1"
                            >
                              <label className="block text-xs text-muted-foreground font-medium truncate">
                                {cf.name}
                              </label>
                              {cf.type === 'select' ? (
                                <Select
                                  size="sm"
                                  disabled={!resolvedCanEdit}
                                  value={val || '__empty__'}
                                  onValueChange={(next) => {
                                    if (!resolvedCanEdit) return;
                                    updateBaseRecordCustomField(
                                      selectedRecord.id,
                                      cf.id,
                                      next === '__empty__' ? '' : next
                                    );
                                  }}
                                  options={[
                                    { value: '__empty__', label: '—' },
                                    ...(cf.options ?? []).map((o) => ({ value: o, label: o })),
                                  ]}
                                  aria-label={`Edit ${cf.name}`}
                                  className="w-full"
                                />
                              ) : (
                                <input
                                  type={cf.type === 'number' ? 'number' : 'text'}
                                  readOnly={!resolvedCanEdit}
                                  value={val}
                                  placeholder="—"
                                  onChange={(e) => {
                                    if (!resolvedCanEdit) return;
                                    updateBaseRecordCustomField(
                                      selectedRecord.id,
                                      cf.id,
                                      e.target.value
                                    );
                                  }}
                                  className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-sm text-foreground focus:outline-none focus:border-primary read-only:opacity-80"
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5">
                      Notes
                    </p>
                    <p className="text-foreground/85 leading-relaxed">{selectedRecord.notes}</p>
                  </div>

                  <div className="rounded-lg border border-primary/25 bg-primary/[0.05] p-3.5">
                    <p className="text-xs font-semibold uppercase tracking-wider text-primary mb-1.5">
                      AI Summary
                    </p>
                    <p className="text-foreground/90 leading-relaxed">
                      {selectedRecord.aiFilled
                        ? selectedRecord.aiFieldSummary
                        : 'Not summarized yet. Click "AI Summarize" in the toolbar.'}
                    </p>
                  </div>
                </div>
              </>
            )}
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
    </div>
  );
};
