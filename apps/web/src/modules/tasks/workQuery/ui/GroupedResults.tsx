import React, { useEffect, useId, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import type { GroupedResultsProps, QueryRow, RowGroup } from '../contract';
import { groupRows } from '../engine';
import { groupingSignature } from './queryModel';

function uniqueRows(rows: QueryRow[]): QueryRow[] {
  const seen = new Set<string>();
  const unique: QueryRow[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    unique.push(row);
  }
  return unique;
}

interface GroupStats {
  count: number;
  total: number;
  done: number;
  points: number;
  hasPoints: boolean;
}

function summarize(rows: QueryRow[]): GroupStats {
  let done = 0;
  let points = 0;
  let hasPoints = false;
  for (const row of rows) {
    if (row.values.status === 'done') done += 1;
    const raw = row.values.points;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      hasPoints = true;
      points += raw;
    } else if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) {
      hasPoints = true;
      points += Number(raw);
    }
  }
  return { count: rows.length, total: rows.length, done, points, hasPoints };
}

function nodeKey(parentPath: string, group: RowGroup, index: number): string {
  return `${parentPath}/${index}:${group.field}:${group.key}`;
}

function collectKeys(groups: RowGroup[], parentPath = ''): string[] {
  return groups.flatMap((group, index) => {
    const key = nodeKey(parentPath, group, index);
    return [key, ...collectKeys(group.children, key)];
  });
}

interface GroupNodeProps {
  group: RowGroup;
  groupKey: string;
  depth: number;
  collapsed: Set<string>;
  onToggle: (key: string) => void;
  render: (rows: QueryRow[], label?: string) => React.ReactNode;
}

const GroupNode: React.FC<GroupNodeProps> = ({ group, groupKey, depth, collapsed, onToggle, render }) => {
  const id = useId();
  const contentId = `${id}-group`;
  const isCollapsed = collapsed.has(groupKey);
  const rows = useMemo(() => uniqueRows(group.rows), [group.rows]);
  const stats = useMemo(() => summarize(rows), [rows]);
  const hasChildren = group.children.length > 0;
  const percent = stats.total > 0 ? Math.round((stats.done / stats.total) * 100) : 0;

  return (
    <section
      role="region"
      aria-label={group.label}
      className={depth === 0 ? 'border-b border-border pb-5 last:border-b-0' : undefined}
    >
      <div className="flex flex-wrap items-center gap-x-2.5 pb-1.5">
        <button
          type="button"
          aria-expanded={!isCollapsed}
          aria-controls={contentId}
          aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${group.label}`}
          onClick={() => onToggle(groupKey)}
          className={`${depth === 0 ? 'text-sm' : 'text-[13px]'} inline-flex min-h-8 items-center gap-1 rounded-md text-left font-semibold text-foreground transition-colors duration-150 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer max-md:min-h-11`}
        >
          {isCollapsed ? (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
          )}
          <span className="truncate">{group.label}</span>
        </button>
        <span className="text-[11px] tabular-nums text-fg-3">
          {stats.count} {stats.count === 1 ? 'item' : 'items'}
        </span>
        {stats.total > 0 && (
          <span className="inline-flex items-center gap-1.5 text-[11px] tabular-nums text-fg-3">
            <span
              role="progressbar"
              aria-label={`${group.label} progress`}
              aria-valuemin={0}
              aria-valuemax={stats.total}
              aria-valuenow={stats.done}
              className="h-1.5 w-16 overflow-hidden rounded-full bg-muted"
            >
              <span
                className="block h-full rounded-full bg-primary transition-[width] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]"
                style={{ width: `${percent}%` }}
              />
            </span>
            {stats.done} of {stats.total} done
          </span>
        )}
        {stats.hasPoints && (
          <span className="text-[11px] tabular-nums text-fg-3">{stats.points} points</span>
        )}
      </div>
      {!isCollapsed && (
        <div id={contentId} className={hasChildren ? 'space-y-4 md:pl-[18px]' : undefined}>
          {hasChildren
            ? group.children.map((child, index) => {
                const childKey = nodeKey(groupKey, child, index);
                return (
                  <GroupNode
                    key={childKey}
                    group={child}
                    groupKey={childKey}
                    depth={depth + 1}
                    collapsed={collapsed}
                    onToggle={onToggle}
                    render={render}
                  />
                );
              })
            : render(rows, group.label)}
        </div>
      )}
    </section>
  );
};

export const GroupedResults: React.FC<GroupedResultsProps> = ({
  rows,
  groups,
  context,
  children,
}) => {
  const signature = useMemo(() => groupingSignature(groups), [groups]);
  const [remembered, setRemembered] = useState<{ signature: string; collapsed: Set<string> }>(
    () => ({ signature, collapsed: new Set() }),
  );
  useEffect(() => {
    setRemembered((previous) =>
      previous.signature === signature ? previous : { signature, collapsed: new Set() },
    );
  }, [signature]);
  const collapsed = remembered.signature === signature ? remembered.collapsed : new Set<string>();

  const grouped = useMemo(
    () => (groups.length > 0 ? groupRows(rows, groups, context) : []),
    [rows, groups, context],
  );
  const allKeys = useMemo(() => collectKeys(grouped), [grouped]);

  if (groups.length === 0) return <>{children(rows)}</>;
  if (grouped.length === 0) return <>{children(rows)}</>;

  const updateCollapsed = (next: Set<string>) => setRemembered({ signature, collapsed: next });
  const toggle = (key: string) => {
    const next = new Set(collapsed);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    updateCollapsed(next);
  };

  return (
    <div className="space-y-4" data-grouped-results>
      <div
        role="group"
        aria-label="Group controls"
        className="flex flex-wrap items-center justify-end gap-1.5"
      >
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => updateCollapsed(new Set(allKeys))}
          className="max-md:h-11"
        >
          <ChevronsDownUp className="h-3.5 w-3.5" aria-hidden="true" />
          Collapse all
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => updateCollapsed(new Set())}
          className="max-md:h-11"
        >
          <ChevronsUpDown className="h-3.5 w-3.5" aria-hidden="true" />
          Expand all
        </Button>
      </div>
      {grouped.map((group, index) => {
        const key = nodeKey('', group, index);
        return (
          <GroupNode
            key={key}
            group={group}
            groupKey={key}
            depth={0}
            collapsed={collapsed}
            onToggle={toggle}
            render={children}
          />
        );
      })}
    </div>
  );
};
