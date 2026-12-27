import React, { useEffect, useMemo, useState } from 'react';
import {
  CalendarRange, Columns3, Filter, Layers, List, ListChecks, Pin, Plus,
  RotateCcw, Search, Shapes, SlidersHorizontal, X,
} from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { cn } from '../../../lib/cn';
import { workChangeError } from '../../../lib/workHierarchy';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem, TaskStatus } from '../../../types/achilles';
import type { Explorer } from '../workQuery/contract';
import { emptyExplorer } from '../workQuery/contract';
import { filterRows } from '../workQuery/engine';
import { ExplorerControls } from '../workQuery/ui';
import { OutlineToggleAll } from '../workOutline';
import type { WorkSurface } from '../workSurface';
import { AllWorkResults } from './AllWorkResults';
import { BulkDialog } from './BulkDialog';
import { CreateWorkDialog, type CreateWorkDefaults } from './CreateWorkDialog';
import { CustomTypeDialog } from './CustomTypeDialog';
import { DisplayDialog } from './DisplayDialog';
import { FilterDialog } from './FilterDialog';
import { inputClass } from './formStyles';
import { SaveViewDialog } from './SaveViewDialog';
import type { ColumnPrefs, GroupKey, Layout, SortKey, WorkFilters } from './types';
import { DEFAULT_COLUMNS, DEFAULT_FILTERS } from './types';
import { useDemoWorkNotifier } from './demoWorkNotify';
import { useWorkPrefs } from './useWorkPrefs';
import { useWorkTree } from './useWorkTree';
import { directMoveBlocked, stageLabel } from './workflow';
import {
  activeFilterCaptions,
  canEditTask,
  cloneFilters,
  createSavedView,
  filterItems,
  hasActiveFilters,
  isTaskArchived,
  precheckBulk,
  sortItems,
  uniqueItems,
  type BulkPatch,
  type FilterLookups,
} from './workRules';
import {
  clearExplorerWhere,
  cloneExplorer,
  explorerFromLegacy,
  explorerWithGroups,
  explorerWithOrder,
  groupFromExplorer,
  groupsFromLegacyGroup,
  hasExplorerWhere,
  isSavedViewDirty,
  orderingToSort,
  sortToOrdering,
} from './explorerState';
import { useWorkQueryModel } from './useWorkQuery';
import { useDemoReorder } from './useDemoReorder';
import { legacyFilterLookup } from './workQueryAdapter';

type DialogName = 'filter' | 'display' | 'bulk' | 'save' | 'create' | 'type' | null;

/** How many are active, as wide as the icon it stands in for. */
const ActiveCount: React.FC<{ value: number }> = ({ value }) => (
  <span className="-mx-0.5 grid h-[18px] min-w-[18px] place-items-center rounded-full bg-primary/12 px-0.5 text-[11px] tabular-nums text-primary">
    {value}
  </span>
);

export const AllWork: React.FC<WorkSurface> = (surface) => {
  const app = useAchilles();
  const notifier = useDemoWorkNotifier();
  const { state: prefs, store } = useWorkPrefs();
  const customTypes = prefs.customTypes;
  const [filters, setFilters] = useState<WorkFilters>({ ...DEFAULT_FILTERS });
  const [layout, setLayout] = useState<Layout>('List');
  const [group, setGroup] = useState<GroupKey>('');
  const [sort, setSort] = useState<SortKey>('Due date');
  const [explorer, setExplorer] = useState<Explorer>(() => emptyExplorer());
  const [columns, setColumns] = useState<ColumnPrefs>({ ...DEFAULT_COLUMNS });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [activeSaved, setActiveSaved] = useState('');
  const [dialog, setDialog] = useState<DialogName>(null);
  const [createDefaults, setCreateDefaults] = useState<CreateWorkDefaults>({});
  const [moveError, setMoveError] = useState('');
  const [liveMessage, setLiveMessage] = useState('');

  const baseItems = useMemo(() => uniqueItems(surface.items), [surface.items]);
  const queryModel = useWorkQueryModel(surface, baseItems, customTypes);
  const lookups = useMemo<FilterLookups>(
    () => ({
      projects: surface.projects,
      teams: app.teams,
      users: app.users,
      customTypes,
      surface: surface.teams,
      inContext: surface.inContext,
      attribution: legacyFilterLookup(queryModel),
    }),
    [surface.projects, app.teams, app.users, customTypes, surface.teams, surface.inContext, queryModel],
  );
  const manualOrder = useDemoReorder({
    sort, hasFilter: hasActiveFilters(filters) || hasExplorerWhere(explorer),
    canEdit: app.currentUser.orgRole !== 'guest', hasExplorerOrder: explorer.order.length > 0,
    visibleIds: baseItems.map((item) => item.id), announce: setLiveMessage,
  });
  const legacyFiltered = useMemo(
    () => sortItems(filterItems(baseItems, filters, lookups), sort, manualOrder.manualOrder),
    [baseItems, filters, lookups, sort, manualOrder.manualOrder],
  );
  const preExplorerRows = useMemo(
    () => legacyFiltered.map((task) => queryModel.rowById.get(task.id)).filter((row): row is NonNullable<typeof row> => !!row),
    [legacyFiltered, queryModel],
  );
  const queryRows = useMemo(
    () => filterRows(preExplorerRows, explorer, queryModel.context),
    [preExplorerRows, explorer, queryModel.context],
  );
  const itemById = useMemo(() => new Map(baseItems.map((item) => [item.id, item])), [baseItems]);
  const filtered = useMemo(() => {
    const seen = new Set<string>();
    const out: TaskItem[] = [];
    for (const row of queryRows) {
      const item = itemById.get(row.id);
      if (!item || seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(item);
    }
    return out;
  }, [queryRows, itemById]);
  const visibleIdSet = useMemo(() => new Set(filtered.map((item) => item.id)), [filtered]);
  const visibleSelected = useMemo(
    () => new Set([...selected].filter((id) => visibleIdSet.has(id))),
    [selected, visibleIdSet],
  );
  const captions = activeFilterCaptions(filters, lookups, queryModel.context.options);
  const hasLocalFilters = hasActiveFilters(filters) || hasExplorerWhere(explorer);
  const focus = surface.teams.focus;
  const focusName = focus ? surface.teams.contexts.find((context) => context.key === focus)?.name ?? focus : '';
  const views = prefs.savedViews.filter((view) => view.ownerId === app.currentUser.id);
  const saved = views.find((view) => view.id === activeSaved);
  const savedDirty = !!saved && isSavedViewDirty(saved, {
    filters,
    search: filters.q,
    explorer,
    layout,
    columns,
  });
  const canEdit = (task: TaskItem) => canEditTask(task, surface.projects, app.currentUser, app.teams);

  useEffect(() => {
    setSelected(new Set());
  }, [surface.teams.focus]);

  useEffect(() => {
    // A row that a filter hides leaves the selection for good, so it cannot return already ticked.
    setSelected((prev) => {
      const next = new Set([...prev].filter((id) => visibleIdSet.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [visibleIdSet]);

  useEffect(() => {
    if (activeSaved && !prefs.savedViews.some((view) => view.id === activeSaved && view.ownerId === app.currentUser.id)) {
      setActiveSaved('');
    }
  }, [activeSaved, prefs.savedViews, app.currentUser.id]);

  const toggleSelect = (id: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const openItem = (id: string) => surface.open({ kind: 'item', id });

  const moveWork = (id: string, status: TaskStatus): boolean => {
    const task = baseItems.find((item) => item.id === id);
    if (!task) return false;
    if (isTaskArchived(task, surface.projects)) {
      setMoveError(`${task.key ?? task.title}: Archived work is read-only.`);
      return false;
    }
    const locked = directMoveBlocked(task);
    if (locked) {
      setMoveError(`${task.key ?? task.title}: ${locked}`);
      return false;
    }
    const guard = workChangeError(baseItems, task, { status });
    if (guard) {
      setMoveError(`${task.key ?? task.title}: ${guard}`);
      setLiveMessage(`Move refused. ${guard}`);
      return false;
    }
    const ok = app.updateTask(id, { status });
    if (!ok) {
      setMoveError(`Could not move ${task.key ?? task.title}.`);
      return false;
    }
    if (status !== task.status) notifier.notifyStatusChanged(task, status);
    setMoveError('');
    setLiveMessage(`Moved ${task.key ?? task.title} to ${stageLabel({ ...task, status }, customTypes)}.`);
    return true;
  };

  const applyBulk = (patch: BulkPatch): string | null => {
    const ids = [...visibleSelected];
    const problem = precheckBulk(ids, patch, baseItems, surface.projects, canEdit);
    if (problem) return problem;
    const newlyAssigned: TaskItem[] = [];
    for (const id of ids) {
      const target = baseItems.find((item) => item.id === id);
      if (!app.updateTask(id, patch)) {
        notifier.notifyBulkAssigned(newlyAssigned);
        return 'Could not apply some changes. Selection kept for retry.';
      }
      if (target && patch.assigneeId && patch.assigneeId !== target.assigneeId) {
        newlyAssigned.push({ ...target, ...patch, assigneeId: patch.assigneeId });
      }
    }
    notifier.notifyBulkAssigned(newlyAssigned);
    setSelected(new Set());
    const message = `Updated ${ids.length} item${ids.length === 1 ? '' : 's'}.`;
    setLiveMessage(message);
    app.showToast('Bulk updated', message, 'success');
    return null;
  };

  const restoreView = (id: string) => {
    if (!id) {
      setActiveSaved('');
      return;
    }
    const view = views.find((row) => row.id === id);
    if (!view) return;
    const restoredFilters = cloneFilters(view.filters ?? DEFAULT_FILTERS);
    const legacy = view as typeof view & { sort?: SortKey; group?: GroupKey };
    const restoredExplorer = view.explorer
      ? cloneExplorer(view.explorer)
      : explorerFromLegacy(legacy.sort, legacy.group);
    setFilters(restoredFilters);
    setExplorer(restoredExplorer);
    setSort(orderingToSort(restoredExplorer.order[0]) ?? 'Due date');
    setGroup(groupFromExplorer(restoredExplorer.groups));
    setLayout(view.layout);
    setColumns({ ...view.columns });
    setActiveSaved(id);
  };

  const saveView = (name: string): string | null => {
    const result = createSavedView(prefs.savedViews, app.currentUser.id, activeSaved, name, {
      filters: cloneFilters(filters),
      search: filters.q,
      explorer: cloneExplorer(explorer),
      layout,
      columns: { ...columns },
    });
    if (result.error) return result.error;
    store.patch({ savedViews: result.views });
    setActiveSaved(result.id);
    return null;
  };

  const removeSaved = () => {
    if (!activeSaved) return;
    store.patch({ savedViews: prefs.savedViews.filter((view) => view.id !== activeSaved) });
    setActiveSaved('');
  };

  const removeFilter = (key: string) => {
    if (key === 'archive') setFilters((prev) => ({ ...prev, archive: 'hide' }));
    else setFilters((prev) => ({ ...prev, [key]: '' }));
  };

  const handleExplorerChange = (next: Explorer) => {
    const cloned = cloneExplorer(next);
    const hadExplicitOrder = explorer.order.length > 0;
    setExplorer(cloned);
    setGroup(groupFromExplorer(cloned.groups));
    if (cloned.order.length > 0) {
      const mapped = orderingToSort(cloned.order[0]);
      if (mapped) setSort(mapped);
    } else if (hadExplicitOrder) {
      setSort('Due date');
    }
  };

  const handleGroupChange = (next: GroupKey) => {
    setGroup(next);
    setExplorer((current) => explorerWithGroups(current, groupsFromLegacyGroup(next)));
  };

  const handleSortChange = (next: SortKey) => {
    setSort(next);
    const ordering = sortToOrdering(next);
    setExplorer((current) => explorerWithOrder(current, ordering ? [ordering] : []));
  };

  const resetLocal = () => {
    setFilters({ ...DEFAULT_FILTERS });
    setExplorer((current) => clearExplorerWhere(current));
  };

  const openCreate = (defaults: CreateWorkDefaults = {}) => {
    setCreateDefaults(defaults);
    setDialog('create');
  };

  const tree = useWorkTree(baseItems, filtered, surface.projects, filters.archive === 'hide', app.currentUser, canEdit);

  const bulkCandidates = filtered.filter((task) => !isTaskArchived(task, surface.projects) && canEdit(task));

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-2 px-4 pt-3 md:gap-3 md:px-6 md:pt-4">
      <header className="flex flex-wrap items-center gap-2">
        <span className="cal-tone-blue inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[var(--ce-bg)] text-[var(--ce-text)]">
          <Layers className="h-4 w-4" />
        </span>
        <h1 className="min-w-0 flex-1 truncate text-[17px] font-semibold tracking-[-0.01em] text-foreground">
          {saved?.name ?? 'All Work'}
        </h1>
        <div className="flex flex-wrap items-center gap-1.5">
          {app.currentUser.orgRole !== 'guest' && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="New work type"
              onClick={() => setDialog('type')}
              className="max-md:h-11"
            >
              <Shapes className="h-3.5 w-3.5" />
              <span className="max-sm:sr-only">New work type</span>
            </Button>
          )}
          <Button type="button" size="sm" onClick={() => openCreate()} className="max-md:h-11">
            <Plus className="h-3.5 w-3.5" />
            New work
          </Button>
        </div>
      </header>

      {focus && (
        <div className="cal-tone-blue flex flex-wrap items-center gap-2 rounded-md bg-[var(--ce-bg)] px-3 py-2 text-xs text-[var(--ce-text)]">
          <span className="min-w-0 flex-1 truncate">Focused on {focusName}</span>
          <button
            type="button"
            onClick={() => surface.teams.setFocus(null)}
            className="inline-flex h-7 items-center gap-1 rounded-md px-2 font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 cursor-pointer"
          >
            Clear focus
          </button>
        </div>
      )}

      {/* One row at 1280 px, whatever is active: a count takes the place of its icon, a view name is cut. */}
      <div className="flex flex-wrap items-center gap-1.5 md:gap-1 md:[&_button]:px-2.5">
        <label className="relative min-w-36 flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" aria-hidden="true" />
          <input
            type="search"
            value={filters.q}
            onChange={(event) => setFilters((prev) => ({ ...prev, q: event.target.value }))}
            placeholder="Search work"
            aria-label="Search work list"
            className={cn(inputClass, 'pl-8')}
          />
        </label>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={captions.length ? `Filter, ${captions.length} active` : 'Filter'}
          onClick={() => setDialog('filter')}
          className="max-md:h-11"
        >
          {captions.length > 0 ? <ActiveCount value={captions.length} /> : <Filter className="h-3.5 w-3.5" />}
          Filter
        </Button>
        <Button type="button" variant="outline" size="sm" aria-label="Display options" onClick={() => setDialog('display')} className="max-md:h-11">
          <SlidersHorizontal className="h-3.5 w-3.5" />
          Display
        </Button>
        <div className="contents max-md:flex max-md:w-full max-md:items-center max-md:gap-1.5 max-md:overflow-x-auto max-md:[&>*]:shrink-0">
        <Button type="button" variant="outline" size="sm" aria-label="Bulk edit" onClick={() => setDialog('bulk')} className="max-md:h-11">
          {visibleSelected.size > 0 ? <ActiveCount value={visibleSelected.size} /> : <ListChecks className="h-3.5 w-3.5" />}
          <span className="max-sm:sr-only">Bulk edit</span>
        </Button>
        <Button type="button" variant="outline" size="sm" aria-label="Save view" onClick={() => setDialog('save')} className="max-md:h-11">
          <Pin className="h-3.5 w-3.5" />
          <span className="max-sm:sr-only">Save view</span>
        </Button>
        <label className="flex items-center gap-1">
          <span className="sr-only">Saved views</span>
          <select
            aria-label="Saved views"
            value={activeSaved}
            title={views.find((view) => view.id === activeSaved)?.name}
            onChange={(event) => restoreView(event.target.value)}
            className={cn(inputClass, 'h-8 w-[122px] text-ellipsis max-md:h-11')}
          >
            <option value="">Saved views</option>
            {views.map((view) => (
              <option key={view.id} value={view.id}>
                {view.name}
              </option>
            ))}
          </select>
        </label>
        {activeSaved && (
          <Button type="button" variant="ghost" size="iconSm" aria-label="Remove saved view" onClick={removeSaved} className="max-md:h-11 max-md:w-11">
            <X className="h-3.5 w-3.5" />
          </Button>
        )}
        <span className="hidden md:flex-1 md:block" />
        <div className="contents max-md:order-first max-md:block">
        <SegmentedControl
          ariaLabel="View"
          size="sm"
          value={layout}
          onValueChange={(next) => setLayout(next as Layout)}
          options={[
            { value: 'List', label: 'List', icon: <List className="h-3.5 w-3.5" /> },
            { value: 'Board', label: 'Board', icon: <Columns3 className="h-3.5 w-3.5" /> },
            { value: 'Timeline', label: 'Timeline', icon: <CalendarRange className="h-3.5 w-3.5" /> },
          ]}
        />
        </div>
        </div>
      </div>

      <div className="min-w-0 w-full">
        <ExplorerControls
          value={explorer}
          onChange={handleExplorerChange}
          context={queryModel.context}
          rows={preExplorerRows}
        />
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-3 max-md:flex-nowrap max-md:overflow-x-auto max-md:[&>*]:shrink-0">
        <span className="tabular-nums" role="status" aria-label="Matching work" data-work-count>
          {filtered.length} {filtered.length === 1 ? 'item' : 'items'}
        </span>
        {activeSaved && savedDirty && (
          <span className="inline-flex h-5 items-center rounded-full bg-muted px-1.5 text-[10px] font-medium text-fg-2" data-saved-view-dirty>
            Modified
          </span>
        )}
        {captions.map(({ key, caption }) => (
          <span key={key} className="inline-flex h-6 items-center gap-1 rounded-full border border-border bg-muted/40 pl-2 pr-1 text-[11px] text-fg-2">
            {caption}
            <button
              type="button"
              aria-label={`Remove filter ${caption}`}
              onClick={() => removeFilter(key)}
              className="grid h-5 w-5 place-items-center rounded-full hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
        {filters.q && (
          <span className="inline-flex h-6 items-center gap-1 rounded-full border border-border bg-muted/40 pl-2 pr-1 text-[11px] text-fg-2">
            Search: {filters.q}
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setFilters((prev) => ({ ...prev, q: '' }))}
              className="grid h-5 w-5 place-items-center rounded-full hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        )}
        {hasActiveFilters(filters) && (
          <button
            type="button"
            onClick={resetLocal}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
          >
            <RotateCcw className="h-3 w-3" />
            Reset
          </button>
        )}
        {layout === 'List' && !hasLocalFilters && explorer.groups.length === 0 && (
          <OutlineToggleAll fold={tree.fold} items={tree.foldable} className="ml-auto max-md:h-11" />
        )}
      </div>

      {moveError && (
        <p role="alert" className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-3 py-2 text-xs text-[var(--ce-text)]">
          {moveError}
        </p>
      )}
      <p role="status" aria-live="polite" className="sr-only">
        {liveMessage}
      </p>

      {filtered.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border py-14 text-center">
          <p className="text-sm font-medium text-foreground">No work matches this view.</p>
          <p className="max-w-sm text-xs text-fg-3">
            Active filters and global focus stay visible above. Reset filters or clear focus to widen the list.
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            {hasLocalFilters && (
              <Button type="button" variant="outline" size="sm" onClick={resetLocal}>
                Reset filters
              </Button>
            )}
            {focus && (
              <Button type="button" variant="outline" size="sm" onClick={() => surface.teams.setFocus(null)}>
                Clear focus
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto pb-24 md:pb-4">
          <AllWorkResults
            rows={queryRows}
            groups={explorer.groups}
            context={queryModel.context}
            itemById={itemById}
            allItems={baseItems}
            projects={surface.projects}
            teams={app.teams}
            getUser={app.getUserById}
            columns={columns}
            customTypes={customTypes}
            selectedIds={selected}
            layout={layout}
            onToggleSelect={toggleSelect}
            onOpen={openItem}
            onMove={moveWork}
            reorder={manualOrder.reorder}
            fold={tree.fold}
            filtered={hasLocalFilters}
            inProject={!!focus?.startsWith('project:')}
            pool={tree.pool}
            canAddChild={tree.canAddChild}
            onAddChild={(task) => {
              tree.fold.setFolded(task.id, false);
              openCreate({ parentId: task.id, projectId: task.projectId ?? '', teamId: task.teamId });
            }}
          />
        </div>
      )}

      <FilterDialog
        open={dialog === 'filter'}
        onOpenChange={(open) => setDialog(open ? 'filter' : null)}
        surface={surface}
        items={baseItems}
        projects={surface.projects}
        customTypes={customTypes}
        filters={filters}
        onChange={setFilters}
        productChoices={queryModel.context.options.product}
        featureChoices={queryModel.context.options.feature}
        onReset={resetLocal}
      />
      <DisplayDialog
        open={dialog === 'display'}
        onOpenChange={(open) => setDialog(open ? 'display' : null)}
        group={group}
        sort={sort}
        columns={columns}
        onGroupChange={handleGroupChange}
        onSortChange={handleSortChange}
        onColumnsChange={setColumns}
      />
      <BulkDialog
        open={dialog === 'bulk'}
        onOpenChange={(open) => setDialog(open ? 'bulk' : null)}
        candidates={bulkCandidates}
        projects={surface.projects}
        teams={app.teams}
        selectedIds={visibleSelected}
        onToggle={toggleSelect}
        onApply={applyBulk}
      />
      <SaveViewDialog
        open={dialog === 'save'}
        onOpenChange={(open) => setDialog(open ? 'save' : null)}
        onSave={saveView}
        initialName={saved?.name ?? ''}
      />
      <CreateWorkDialog
        open={dialog === 'create'}
        onOpenChange={(open) => setDialog(open ? 'create' : null)}
        surface={surface}
        defaults={createDefaults}
        onCreated={(id) => setLiveMessage(`Created ${baseItems.find((item) => item.id === id)?.key ?? 'work'}.`)}
      />
      <CustomTypeDialog open={dialog === 'type'} onOpenChange={(open) => setDialog(open ? 'type' : null)} />
    </div>
  );
};
