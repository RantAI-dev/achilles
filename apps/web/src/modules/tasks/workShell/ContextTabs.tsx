import React from 'react';
import { ArrowLeft, Box, FolderKanban } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import type { WorkDestination } from '../workSurface';
import type { ContextKey } from '../workTeams/contract';

export interface ContextTabsProps {
  context: ContextKey;
  name: string;
  kind: 'product' | 'project';
  active: string;
  onOpen: (destination: WorkDestination) => void;
}

const PRODUCT_TABS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'overview', label: 'Overview' },
  { key: 'catalog', label: 'Catalog' },
  { key: 'all-work', label: 'All Work' },
  { key: 'projects', label: 'Projects' },
  { key: 'discovery', label: 'Discovery' },
  { key: 'releases', label: 'Releases' },
  { key: 'calendar', label: 'Calendar' },
  { key: 'docs', label: 'Docs' },
  { key: 'teams', label: 'Teams' },
];

const PROJECT_TABS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'overview', label: 'Overview' },
  { key: 'work', label: 'Work' },
  { key: 'timeline', label: 'Timeline' },
  { key: 'scope', label: 'Scope' },
  { key: 'results', label: 'Results' },
  { key: 'controls', label: 'Controls' },
  { key: 'calendar', label: 'Calendar' },
  { key: 'docs', label: 'Docs' },
  { key: 'teams', label: 'Teams' },
];

/** Scoped product/project tabs around the connected hubs; Work never adds a global Calendar. */
export const ContextTabs: React.FC<ContextTabsProps> = ({ context, name, kind, active, onOpen }) => {
  const id = context.slice(context.indexOf(':') + 1);
  const tabs = kind === 'product' ? PRODUCT_TABS : PROJECT_TABS;
  return (
    <header className="shrink-0 border-b border-border bg-background px-4 pt-4 md:px-6">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => onOpen({ kind, id, tab: 'overview' })}
          className="h-8 max-md:h-11"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back
        </Button>
        <span
          className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-border bg-card text-muted-foreground"
          aria-hidden="true"
        >
          {kind === 'product' ? <Box className="h-4 w-4" /> : <FolderKanban className="h-4 w-4" />}
        </span>
        <h1 className="min-w-0 flex-1 truncate text-lg font-semibold tracking-[-0.02em] text-foreground">{name}</h1>
      </div>
      <nav aria-label={`${name} sections`} className="mt-3 flex min-w-0 flex-wrap items-center gap-1">
        {tabs.map((tab) => {
          const selected = active === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              aria-current={selected ? 'page' : undefined}
              onClick={() => onOpen({ kind, id, tab: tab.key })}
              className={
                selected
                  ? 'rounded-md bg-secondary px-2.5 py-1.5 text-[13px] font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11'
                  : 'rounded-md px-2.5 py-1.5 text-[13px] text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11'
              }
            >
              {tab.label}
            </button>
          );
        })}
      </nav>
    </header>
  );
};
