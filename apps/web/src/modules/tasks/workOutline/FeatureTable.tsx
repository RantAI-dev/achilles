import React from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight, Layers, Pencil, Plus } from 'lucide-react';
import { cn } from '../../../lib/cn';

export interface FeatureItem {
  id: string;
  name: string;
  /** Sits below the feature above it. */
  isChild: boolean;
  /** Last of its siblings: the branch line ends here. */
  isLast?: boolean;
  childCount: number;
  /** Set on a feature whose children can be folded away. */
  expanded?: boolean;
  /** Named when a filter shows a child without its parent. */
  parentLabel?: string;
  stage: { label: string; tone: string };
  owner: { name: string; avatar: React.ReactNode };
  openWork?: number;
  release?: string;
}

export interface FeatureArea {
  id: string;
  name: string;
  count: number;
  features: readonly FeatureItem[];
}

export interface FeatureTableProps {
  areas: readonly FeatureArea[];
  onOpen: (id: string) => void;
  onOpenWork?: (id: string) => void;
  onToggle: (id: string) => void;
  onAdd?: (areaId: string) => void;
  onEditArea?: (areaId: string) => void;
}

const FROM_MD = '@max-[640px]:hidden';
const FROM_LG = '@max-[820px]:hidden';
const iconButton =
  'grid h-7 w-7 shrink-0 place-items-center rounded-md text-fg-3 transition-colors duration-150 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer max-md:h-11 max-md:w-11';

/** A product's features by area, with who owns each one and what is moving in it. */
export const FeatureTable: React.FC<FeatureTableProps> = ({ areas, onOpen, onOpenWork, onToggle, onAdd, onEditArea }) => {
  const features = areas.flatMap((area) => area.features);
  const work = features.some((feature) => feature.openWork !== undefined);
  const releases = features.some((feature) => feature.release !== undefined);
  const extra = `${work ? '92px ' : ''}${releases ? '120px ' : ''}`;
  const style = {
    '--features-xs': 'minmax(0,1fr) auto 28px',
    '--features-md': 'minmax(0,1fr) 116px 168px 28px',
    '--features-lg': `minmax(0,1fr) 124px 176px ${extra}28px`,
  } as React.CSSProperties;
  const grid = cn(
    'grid items-center gap-x-3 grid-cols-(--features-xs)',
    '@[640px]:grid-cols-(--features-md) @[820px]:grid-cols-(--features-lg)',
  );
  return (
    <div className="@container min-w-0">
      <div role="table" aria-label="Features" style={style}>
        <div role="rowgroup">
          <div role="row" className={cn(grid, 'min-h-9 border-b border-border pr-1 text-xs text-fg-3 @max-[640px]:sr-only')}>
            <span role="columnheader" className="pl-9">Feature</span>
            <span role="columnheader">Status</span>
            <span role="columnheader" className={FROM_MD}>Owner</span>
            {work && <span role="columnheader" className={FROM_LG}>Open work</span>}
            {releases && <span role="columnheader" className={FROM_LG}>Last release</span>}
            <span role="columnheader"><span className="sr-only">Open</span></span>
          </div>
        </div>
        {areas.map((area) => (
          <div key={area.id} role="rowgroup" aria-label={`Area ${area.name}`} className="[&+&]:mt-3">
            <div role="row" className="flex min-h-9 items-center gap-1 border-b border-border bg-muted/45 pl-3 pr-1">
              <h3 role="cell" className="flex min-w-0 flex-1 items-center gap-2 text-[13px] font-semibold text-foreground">
                <Layers className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
                <span className="truncate">{area.name}</span>
                <span className="text-xs font-normal tabular-nums text-fg-3">{area.count}</span>
              </h3>
              {(onAdd || onEditArea) && (
                <span role="cell" className="flex items-center">
                  {onEditArea && (
                    <button type="button" className={iconButton} aria-label={`Edit area ${area.name}`} onClick={() => onEditArea(area.id)}>
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  )}
                  {onAdd && (
                    <button type="button" className={iconButton} aria-label={`Add feature in ${area.name}`} title="Add feature" onClick={() => onAdd(area.id)}>
                      <Plus className="h-4 w-4" aria-hidden="true" />
                    </button>
                  )}
                </span>
              )}
            </div>
            {area.features.length === 0 && (
              <div role="row" className="border-b border-border py-3 pl-9 text-[13px] text-fg-3"><span role="cell">No features in this area yet.</span></div>
            )}
            {area.features.map((feature) => (
              <div key={feature.id} role="row" className={cn(grid, 'relative min-h-12 border-b border-border pr-1 text-[13px] transition-colors duration-150 hover:bg-hover')}>
                <div role="cell" className={cn('flex min-w-0 items-center gap-1.5 self-stretch pl-1', feature.isChild && 'pl-12')}>
                  {feature.isChild && !feature.parentLabel && (
                    <span className="pointer-events-none absolute -top-px bottom-0 left-[18px]" aria-hidden="true">
                      {!feature.isLast && <span className="absolute inset-y-0 left-0 border-l border-fg-3/35" />}
                      <span className="absolute left-0 top-0 h-[25px] w-5 rounded-bl-md border-b border-l border-fg-3/35" />
                    </span>
                  )}
                  {feature.expanded !== undefined ? (
                    <button
                      type="button"
                      aria-label={`${feature.expanded ? 'Collapse' : 'Expand'} ${feature.name}`}
                      aria-expanded={feature.expanded}
                      onClick={() => onToggle(feature.id)}
                      className={cn(iconButton, 'max-md:w-7')}
                    >
                      {feature.expanded ? <ChevronDown className="h-4 w-4" aria-hidden="true" /> : <ChevronRight className="h-4 w-4" aria-hidden="true" />}
                    </button>
                  ) : (
                    !feature.isChild && <span className="w-7 shrink-0" aria-hidden="true" />
                  )}
                  <span className="min-w-0 py-1.5">
                    {feature.parentLabel && <span className="block truncate text-xs text-fg-3">{feature.parentLabel}</span>}
                    <span className="flex min-w-0 items-center gap-2">
                      <button
                        type="button"
                        title={feature.name}
                        onClick={() => onOpen(feature.id)}
                        className={cn(
                          'min-w-0 truncate rounded-sm py-1 text-left text-foreground hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer',
                          !feature.isChild && 'font-semibold',
                        )}
                      >
                        {feature.name}
                      </button>
                      {feature.childCount > 0 && (
                        <span className="shrink-0 text-xs tabular-nums text-fg-3">
                          {feature.childCount}
                          <span className="sr-only">{feature.childCount === 1 ? ' subfeature' : ' subfeatures'}</span>
                        </span>
                      )}
                    </span>
                  </span>
                </div>
                <div role="cell" className="min-w-0">
                  <span className={cn(feature.stage.tone, 'inline-flex h-[22px] max-w-full items-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--ce-bg)] px-2 text-xs font-medium text-[var(--ce-text)]')}>
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
                    {feature.stage.label}
                  </span>
                </div>
                <div role="cell" className={cn('flex min-w-0 items-center gap-2 text-fg-2', FROM_MD)}>
                  {feature.owner.avatar}
                  <span className="truncate">{feature.owner.name}</span>
                </div>
                {work && (
                  <div role="cell" className={FROM_LG}>
                    <button
                      type="button"
                      title={`Open work for ${feature.name}`}
                      onClick={() => onOpenWork?.(feature.id)}
                      className="inline-flex min-h-7 items-center gap-1.5 rounded-sm tabular-nums text-fg-2 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
                    >
                      {feature.openWork ?? 0}
                      <span className="sr-only"> open</span>
                      <ArrowUpRight className="h-3 w-3 text-fg-3" aria-hidden="true" />
                    </button>
                  </div>
                )}
                {releases && <div role="cell" className={cn('truncate text-fg-2', FROM_LG)}>{feature.release || <span className="text-fg-3">–</span>}</div>}
                <div role="cell">
                  <button type="button" className={cn(iconButton, 'max-md:w-7')} aria-label={`Open ${feature.name}`} onClick={() => onOpen(feature.id)}>
                    <ChevronRight className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
};
