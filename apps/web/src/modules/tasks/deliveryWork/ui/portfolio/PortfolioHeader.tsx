import React, { useState } from 'react';
import { Archive, Boxes, ChartGantt, HeartPulse, LayoutGrid, MoreHorizontal, Plus, Table2, UserRound, UsersRound } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import { ExpandingSearch } from '../../../../../components/ui/ExpandingSearch';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../../../../components/ui/menu';
import { Tooltip } from '../../../../../components/ui/tooltip';
import { cn } from '../../../../../lib/cn';
import { SentencePick } from '../../../workShell/SentencePick';
import type { PortfolioGrouping, PortfolioLayout, PortfolioView } from './portfolioView';

export const LAYOUT_TEXT: Record<PortfolioLayout, string> = { table: 'Table', gallery: 'Gallery', timeline: 'Timeline' };
export const LAYOUT_ICON: Record<PortfolioLayout, React.FC<{ className?: string }>> = {
  table: Table2,
  gallery: LayoutGrid,
  timeline: ChartGantt,
};
const GROUP_TEXT: Record<PortfolioGrouping, string> = { health: 'Health', lead: 'Lead', team: 'Team', product: 'Product' };
const GROUP_ICON: Record<PortfolioGrouping, React.FC<{ className?: string }>> = {
  health: HeartPulse,
  lead: UserRound,
  team: UsersRound,
  product: Boxes,
};

const chipClass =
  'inline-flex h-9 min-w-0 shrink items-center gap-1.5 rounded-full px-3 text-sm font-medium transition-[transform,background-color,color] duration-150 active:scale-[0.96] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring';

const tabClass =
  'inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium transition-colors duration-150 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

interface PortfolioHeaderProps {
  count: number;
  view: PortfolioView;
  onView: (patch: Partial<PortfolioView>) => void;
  layouts: PortfolioLayout[];
  products: { key: string; name: string }[];
  query: string;
  onQuery: (q: string) => void;
  onCreate: () => void;
  canCreate: boolean;
  isPhone: boolean;
}

/** ⋯: whether archived projects are listed. */
const MoreMenu: React.FC<{ archived: boolean; onArchived: () => void }> = ({ archived, onArchived }) => {
  const [open, setOpen] = useState(false);
  return (
    <MenuRoot open={open} onOpenChange={setOpen}>
      <Tooltip content="View options" side="bottom">
        <MenuTrigger
          aria-label="View options"
          className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <MoreHorizontal className="h-4 w-4" />
        </MenuTrigger>
      </Tooltip>
      <MenuContent side="bottom" align="end" className="min-w-48">
        <MenuItem
          onClick={() => {
            onArchived();
            setOpen(false);
          }}
        >
          <Archive className="h-4 w-4 text-fg-2" />
          {archived ? 'Hide archived' : 'Include archived'}
        </MenuItem>
      </MenuContent>
    </MenuRoot>
  );
};

/** Title, search and New project on one row; the layouts as tabs and the filter sentence under it. */
export const PortfolioHeader: React.FC<PortfolioHeaderProps> = ({
  count,
  view,
  onView,
  layouts,
  products,
  query,
  onQuery,
  onCreate,
  canCreate,
  isPhone,
}) => {
  const product = products.find((p) => p.key === view.product);
  const boxes = <Boxes className="h-3.5 w-3.5" />;
  const GroupIcon = GROUP_ICON[view.group];
  return (
    <div className={cn('shrink-0 pt-4', isPhone ? 'px-4' : 'px-6')}>
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <h1 className="truncate text-lg font-semibold tracking-[-0.02em] text-foreground">Portfolio</h1>
          <span className="text-[13px] tabular-nums text-fg-3">{count}</span>
        </div>
        {!isPhone && <ExpandingSearch value={query} onChange={onQuery} label="Search projects" />}
        <MoreMenu archived={view.archived} onArchived={() => onView({ archived: !view.archived })} />
        <Button
          type="button"
          size="sm"
          onClick={onCreate}
          disabled={!canCreate}
          title={canCreate ? undefined : 'External guests cannot create projects.'}
          className="h-8"
        >
          <Plus className="h-4 w-4" />
          <span className={isPhone ? 'sr-only' : undefined}>New project</span>
        </Button>
      </div>
      <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-1', isPhone ? 'mt-3' : 'mt-2 shadow-[inset_0_-1px_0_var(--border)]')}>
        {isPhone ? (
          <div role="tablist" aria-label="Views" className="flex min-w-0 items-center gap-1.5">
            {layouts.map((layout) => {
              const Icon = LAYOUT_ICON[layout];
              const on = view.layout === layout;
              return (
                <button
                  key={layout}
                  type="button"
                  role="tab"
                  aria-selected={on}
                  onClick={() => onView({ layout })}
                  className={cn(chipClass, on ? 'bg-brand-soft-2 text-foreground' : 'text-fg-2 shadow-[inset_0_0_0_1px_var(--border)] active:bg-hover')}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  {LAYOUT_TEXT[layout]}
                </button>
              );
            })}
          </div>
        ) : (
        <div role="tablist" aria-label="Views" className="flex min-w-0 items-center gap-0.5">
          {layouts.map((layout) => {
            const Icon = LAYOUT_ICON[layout];
            const on = view.layout === layout;
            return (
              <div
                key={layout}
                className={cn(
                  'relative flex h-10 shrink-0 items-center',
                  on && 'after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground'
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={on}
                  onClick={() => onView({ layout })}
                  className={cn(tabClass, on ? 'text-foreground' : 'text-fg-3 hover:bg-hover hover:text-foreground')}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  {LAYOUT_TEXT[layout]}
                </button>
              </div>
            );
          })}
        </div>
        )}
        <div className="ml-auto flex h-10 min-w-0 items-center gap-1.5 whitespace-nowrap text-[13px] text-fg-3">
          {!isPhone && <span>Projects in</span>}
          <SentencePick
            ariaLabel="Product"
            label={product?.name ?? 'All products'}
            icon={boxes}
            set={!!product}
            value={view.product ?? 'all'}
            options={[
              { value: 'all', label: 'All products', icon: boxes },
              ...products.map((p) => ({ value: p.key, label: p.name, icon: boxes })),
            ]}
            onChange={(v) => onView({ product: v === 'all' ? null : v })}
          />
          {view.layout === 'table' && (
            <>
              {!isPhone && <span>by</span>}
              <SentencePick
                ariaLabel="Group by"
                label={GROUP_TEXT[view.group]}
                icon={<GroupIcon className="h-3.5 w-3.5" />}
                value={view.group}
                options={(Object.keys(GROUP_TEXT) as PortfolioGrouping[]).map((g) => {
                  const Icon = GROUP_ICON[g];
                  return { value: g, label: GROUP_TEXT[g], icon: <Icon className="h-3.5 w-3.5" /> };
                })}
                onChange={(v) => onView({ group: v as PortfolioGrouping })}
              />
            </>
          )}
          {view.layout === 'timeline' && !isPhone && <span>from start to target</span>}
        </div>
      </div>
    </div>
  );
};
