import React, { useMemo, useState } from 'react';
import {
  CalendarRange,
  ChevronsUpDown,
  Columns3,
  Filter,
  Layers,
  List,
  ListChecks,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { SegmentedControl } from '../../../../components/ui/SegmentedControl';
import { cn } from '../../../../lib/cn';
import { inputClass } from '../../registryWork/formStyles';
import { DisplayOptionsDialog } from './DisplayOptionsDialog';
import { WorkFilterDialog } from './WorkFilterDialog';
import { projectName, teamName } from './grouping';
import { formatDateOnly, priorityLabel, statusLabel, typeLabel } from './labels';
import type { PersonOption } from './people';
import type { TeamResponse } from '../../../../api/clients/teams';
import type { WorkProduct, WorkProject } from '../../../../api/clients/work/contexts';
import {
  DEFAULT_FILTERS,
  activeFilterCount,
  type ColumnPrefs,
  type WorkFilterState,
  type WorkGroup,
  type WorkLayout,
  type WorkListContext,
  type WorkSort,
} from './types';

export interface ItemsToolbarProps {
  filters: WorkFilterState;
  onFiltersChange: (next: WorkFilterState) => void;
  context: WorkListContext;
  layout: WorkLayout;
  onLayoutChange: (layout: WorkLayout) => void;
  sort: WorkSort;
  onSortChange: (sort: WorkSort) => void;
  group: WorkGroup;
  onGroupChange: (group: WorkGroup) => void;
  columns: ColumnPrefs;
  onColumnsChange: (columns: ColumnPrefs) => void;
  count: number;
  countPending?: boolean;
  canCreate: boolean;
  onNewWork: () => void;
  projects: readonly WorkProject[];
  products: readonly WorkProduct[];
  teams: readonly TeamResponse[];
  people: readonly PersonOption[];
  observedTypeKeys: readonly string[];
  savedViews?: React.ReactNode;
  /** Opens or closes every branch; only where the list is a tree. */
  onToggleAll?: () => void;
  onBulkEdit?: () => void;
  selectedCount?: number;
  advancedActive?: boolean;
  onResetAdvanced?: () => void;
}

function filterCaptions(filters: WorkFilterState, context: WorkListContext, projects: readonly WorkProject[], products: readonly WorkProduct[], teams: readonly TeamResponse[], people: readonly PersonOption[]) {
  const rows: { key: keyof WorkFilterState; caption: string }[] = [];
  if (filters.q.trim()) rows.push({ key: 'q', caption: `Search: ${filters.q.trim()}` });
  if (filters.productId && !context.productId) {
    const product = products.find((row) => row.id === filters.productId);
    rows.push({ key: 'productId', caption: `Product: ${product?.name ?? 'Selected'}` });
  }
  if (filters.projectId && !context.projectId) {
    const caption =
      filters.projectId === '__none__'
        ? 'No project'
        : `Project: ${projectName({ projects }, filters.projectId)}`;
    rows.push({ key: 'projectId', caption });
  }
  if (filters.teamId && !context.teamId) {
    const caption =
      filters.teamId === '__none__' ? 'No team' : `Team: ${teamName({ teams }, filters.teamId)}`;
    rows.push({ key: 'teamId', caption });
  }
  if (filters.assigneeId && !context.mine) {
    const person = people.find((row) => row.id === filters.assigneeId);
    rows.push({ key: 'assigneeId', caption: `Assignee: ${person?.name ?? 'Selected'}` });
  }
  if (filters.typeKey) rows.push({ key: 'typeKey', caption: `Type: ${typeLabel(filters.typeKey)}` });
  if (filters.category) rows.push({ key: 'category', caption: `Status: ${filters.category === 'open' ? 'Open work' : statusLabel('task', filters.category)}` });
  if (filters.priority) rows.push({ key: 'priority', caption: `Priority: ${priorityLabel(filters.priority)}` });
  if (filters.label.trim()) rows.push({ key: 'label', caption: `Label: ${filters.label.trim()}` });
  if (filters.dueFromOn) rows.push({ key: 'dueFromOn', caption: `Due from ${formatDateOnly(filters.dueFromOn)}` });
  if (filters.dueToOn) rows.push({ key: 'dueToOn', caption: `Due to ${formatDateOnly(filters.dueToOn)}` });
  if (filters.blocker) rows.push({ key: 'blocker', caption: filters.blocker === 'blocked' ? 'Has blocker' : 'No blocker' });
  if (filters.archive !== 'exclude') {
    rows.push({
      key: 'archive',
      caption: filters.archive === 'only' ? 'Archived only' : 'Include archived',
    });
  }
  return rows;
}

export const ItemsToolbar: React.FC<ItemsToolbarProps> = ({
  filters,
  onFiltersChange,
  context,
  layout,
  onLayoutChange,
  sort,
  onSortChange,
  group,
  onGroupChange,
  columns,
  onColumnsChange,
  count,
  countPending = false,
  canCreate,
  onNewWork,
  projects,
  products,
  teams,
  people,
  observedTypeKeys,
  savedViews,
  onToggleAll,
  onBulkEdit,
  selectedCount = 0,
  advancedActive = false,
  onResetAdvanced,
}) => {
  const [filterOpen, setFilterOpen] = useState(false);
  const [displayOpen, setDisplayOpen] = useState(false);
  const captions = useMemo(
    () => filterCaptions(filters, context, projects, products, teams, people),
    [filters, context, projects, products, teams, people],
  );
  const activeCount = activeFilterCount(filters, context);
  const clearFilter = (key: keyof WorkFilterState) => {
    if (key === 'archive') onFiltersChange({ ...filters, archive: 'exclude' });
    else if (key === 'blocker') onFiltersChange({ ...filters, blocker: '' });
    else onFiltersChange({ ...filters, [key]: '' });
  };
  const bucket = context.personalBucket;
  // Inside a project, product or team, that page already carries the h1.
  const embedded = !!(context.projectId || context.productId || context.teamId);
  const Heading = embedded ? 'h2' : 'h1';
  const heading = bucket && bucket !== 'all' ? bucket[0].toUpperCase() + bucket.slice(1)
    : context.mine ? 'My Work' : embedded ? 'Work' : 'All Work';

  const countText = (
    <span className="tabular-nums" data-work-count>
      {countPending ? 'Counting…' : `${count} ${count === 1 ? 'item' : 'items'}`}
    </span>
  );

  return (
    <>
      <header className="flex flex-wrap items-center gap-2">
        {!embedded && <span className="cal-tone-blue inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[var(--ce-bg)] text-[var(--ce-text)]">
          <Layers className="h-4 w-4" aria-hidden="true" />
        </span>}
        <Heading className={cn('min-w-0 truncate font-semibold tracking-[-0.01em] text-foreground', embedded ? 'text-sm' : 'flex-1 text-[17px]')}>
          {heading}
        </Heading>
        {embedded && <span className="ml-0.5 flex-1 text-xs text-fg-3">{countText}</span>}
        {canCreate && (
          <Button type="button" size="sm" onClick={onNewWork} className="max-md:h-11">
            <Plus className="h-3.5 w-3.5" />
            New work
          </Button>
        )}
      </header>

      <div className="flex flex-wrap items-center gap-1.5">
        <label className="relative min-w-[180px] flex-1 max-md:min-w-[120px] sm:max-w-xs">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3"
            aria-hidden="true"
          />
          <input
            type="search"
            value={filters.q}
            onChange={(event) => onFiltersChange({ ...filters, q: event.target.value })}
            placeholder="Search work"
            aria-label="Search work list"
            className={cn(inputClass, 'pl-8')}
          />
        </label>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={activeCount ? `Filter, ${activeCount} active` : 'Filter'}
          onClick={() => setFilterOpen(true)}
          className="max-md:h-11"
        >
          <Filter className="h-3.5 w-3.5" />
          Filter
          {activeCount > 0 && (
            <span className="rounded-full bg-primary/12 px-1.5 text-[11px] tabular-nums text-primary">
              {activeCount}
            </span>
          )}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Display options"
          onClick={() => setDisplayOpen(true)}
          className="max-md:h-11"
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          Display
        </Button>
        <div className="contents max-md:flex max-md:w-full max-md:items-center max-md:gap-1.5 max-md:overflow-x-auto max-md:[&>*]:shrink-0">
        {onBulkEdit && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label="Bulk edit"
            onClick={onBulkEdit}
            className="max-md:h-11"
          >
            <ListChecks className="h-3.5 w-3.5" />
            <span className="max-sm:sr-only">Bulk edit</span>
            {selectedCount > 0 && (
              <span className="rounded-full bg-primary/12 px-1.5 text-[11px] tabular-nums text-primary">
                {selectedCount}
              </span>
            )}
          </Button>
        )}
        {savedViews}
        <span className="hidden md:flex-1 md:block" />
        {onToggleAll && (
          <button
            type="button"
            onClick={onToggleAll}
            aria-label="Expand or collapse all"
            title="Expand or collapse all"
            className="grid h-8 w-8 place-items-center rounded-md text-fg-2 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer max-md:h-11 max-md:w-11"
          >
            <ChevronsUpDown className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
        <div className="contents max-md:order-first max-md:block">
        <SegmentedControl
          ariaLabel="View"
          size="sm"
          value={layout}
          onValueChange={(next) => onLayoutChange(next as WorkLayout)}
          options={[
            { value: 'List', label: 'List', icon: <List className="h-3.5 w-3.5" /> },
            { value: 'Board', label: 'Board', icon: <Columns3 className="h-3.5 w-3.5" /> },
            { value: 'Timeline', label: 'Timeline', icon: <CalendarRange className="h-3.5 w-3.5" /> },
          ]}
        />
        </div>
        </div>
      </div>

      {(!embedded || captions.length > 0) && <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-3 max-md:flex-nowrap max-md:overflow-x-auto max-md:[&>*]:shrink-0">
        {!embedded && countText}
        {captions.map(({ key, caption }) => (
          <span
            key={key}
            className="inline-flex h-6 max-w-full items-center gap-1 rounded-full border border-border bg-muted/40 pl-2 pr-1 text-[11px] text-fg-2"
          >
            <span className="truncate">{caption}</span>
            <button
              type="button"
              aria-label={`Remove filter ${caption}`}
              onClick={() => clearFilter(key)}
              className="grid h-5 w-5 shrink-0 place-items-center rounded-full hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
        {activeCount > 0 && (
          <button
            type="button"
            onClick={() => {
              onFiltersChange({ ...DEFAULT_FILTERS });
              if (advancedActive) onResetAdvanced?.();
            }}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
          >
            <RotateCcw className="h-3 w-3" />
            Reset
          </button>
        )}
      </div>}

      <WorkFilterDialog
        open={filterOpen}
        onOpenChange={setFilterOpen}
        filters={filters}
        context={context}
        onApply={onFiltersChange}
        projects={projects}
        products={products}
        teams={teams}
        people={people}
        observedTypeKeys={observedTypeKeys}
      />
      <DisplayOptionsDialog
        open={displayOpen}
        onOpenChange={setDisplayOpen}
        group={group}
        sort={sort}
        columns={columns}
        onGroupChange={onGroupChange}
        onSortChange={onSortChange}
        onColumnsChange={onColumnsChange}
      />
    </>
  );
};
