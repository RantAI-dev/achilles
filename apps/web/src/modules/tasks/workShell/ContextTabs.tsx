import React from 'react';
import { Box } from 'lucide-react';
import type { WorkDestination } from '../workSurface';
import type { ContextKey } from '../workTeams/contract';
import { PRODUCT_SECTIONS, PROJECT_SECTIONS, sectionBarClass, sectionTabClass } from './sectionTabs';

export interface ContextTabsProps {
  context: ContextKey;
  name: string;
  kind: 'product' | 'project';
  active: string;
  /** The project's color, so its title looks the same here as on its own page. */
  color?: string;
  onOpen: (destination: WorkDestination) => void;
}

/** The product or project title and sections around a page that another module draws, such as Docs. */
export const ContextTabs: React.FC<ContextTabsProps> = ({ context, name, kind, active, color, onOpen }) => {
  const id = context.slice(context.indexOf(':') + 1);
  const tabs = kind === 'product' ? PRODUCT_SECTIONS : PROJECT_SECTIONS;
  return (
    <header className="shrink-0 border-b border-border bg-background px-4 pt-4 md:px-6">
      <div className="flex min-h-9 min-w-0 items-center gap-2.5">
        {kind === 'product' ? (
          <span
            className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-border bg-card text-muted-foreground"
            aria-hidden="true"
          >
            <Box className="h-4.5 w-4.5" />
          </span>
        ) : (
          <span
            className="h-2.5 w-2.5 shrink-0 rounded-full bg-fg-3"
            style={color ? { backgroundColor: color } : undefined}
            aria-hidden="true"
          />
        )}
        <h1 className="min-w-0 flex-1 truncate text-xl font-semibold tracking-[-0.02em] text-foreground">{name}</h1>
      </div>
      <nav aria-label={`${name} sections`} className={sectionBarClass}>
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            aria-current={active === tab.key ? 'page' : undefined}
            onClick={() => onOpen({ kind, id, tab: tab.key })}
            className={sectionTabClass(active === tab.key)}
          >
            {tab.label}
          </button>
        ))}
      </nav>
    </header>
  );
};
