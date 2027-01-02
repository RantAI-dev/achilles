import React, { useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../../components/ui/menu';
import { cn } from '../../../lib/cn';
import { fitChips } from '../../chat/ChatFilterRow';
import type { PhoneTaskGrouping } from '../PhoneTaskList';
import type { TaskProject } from '../../../types/achilles';
import type { WorkView } from './myWorkViews';
import { VIEW_ICON } from './ViewTabs';

// The open chip never takes more than this share of the row, so a long name still leaves room.
const OPEN_SHARE = 0.6;

/** The views a phone can show: a timeline needs a wide screen, so it stays on the desktop. */
export const phoneViews = (views: WorkView[]) => views.filter((v) => v.type !== 'timeline');

/** The phone list's sections for a view: a board by status, a calendar by day, a table by its own grouping. */
export const phoneGrouping = (view: WorkView): PhoneTaskGrouping =>
  view.type === 'board' ? 'status' : view.type === 'calendar' ? 'due' : view.group;

const chip =
  'inline-flex h-9 min-w-0 shrink items-center gap-1.5 rounded-full px-3 text-sm font-medium transition-[transform,background-color,color] duration-150 active:scale-[0.96] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** My work's views as one row of chips on a phone; the open one is always in the row and stays readable. */
export const PhoneViewChips: React.FC<{ views: WorkView[]; current: WorkView; onSelect: (id: string) => void; project?: TaskProject }> = ({
  views,
  current,
  onSelect,
  project,
}) => {
  // The view's project, so a chip like "Q4 only" says what it filters.
  const only = project && (
    <p className="mt-2 flex min-w-0 items-center gap-1.5 text-xs text-fg-3">
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: project.color }} aria-hidden="true" />
      <span className="truncate">Only {project.name}</span>
    </p>
  );
  const rowRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [fitted, setFitted] = useState<ReadonlySet<string> | null>(null);
  const keys = views.map((v) => `${v.id}\t${v.type}\t${v.name}`).join('\n');

  // Chips keep their full size: the ones that do not fit go behind ⌄ instead of shrinking to a letter.
  useLayoutEffect(() => {
    const row = rowRef.current;
    const measure = measureRef.current;
    if (!row || !measure) return;
    const fit = () => {
      const room = row.clientWidth;
      const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
      const sizes = Array.from(measure.children).map((el) => (el as HTMLElement).offsetWidth);
      const pinned = views.findIndex((v) => v.id === current.id);
      const chips = sizes.slice(0, -1).map((w, i) => (i === pinned ? Math.min(w, room * OPEN_SHARE) : w));
      const shown = fitChips(room, [...chips, 0, sizes[sizes.length - 1] + gap], gap, pinned);
      setFitted(new Set(shown.map((i) => views[i].id)));
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    observer.observe(row);
    return () => observer.disconnect();
    // `keys` stands for the views' ids, types and names, the only things that change a chip's width.
  }, [keys, current.id]);

  if (views.length < 2) return only ?? null;
  // Until the first measure every chip shows; the layout effect corrects it before paint.
  const shown = fitted ? views.filter((v) => fitted.has(v.id) || v.id === current.id) : views;
  const hidden = views.filter((v) => !shown.includes(v));
  return (
    <>
    <div ref={rowRef} className="relative mt-3 flex min-w-0 items-center gap-1.5">
    {/* Every chip once at its natural size, then ⌄, for the fit above. */}
    <div ref={measureRef} aria-hidden="true" inert className="pointer-events-none invisible absolute left-0 top-0 flex">
      {views.map((v) => {
        const Icon = VIEW_ICON[v.type];
        return (
          <span key={v.id} className={cn(chip, 'shrink-0 whitespace-nowrap')}>
            <Icon className="h-4 w-4 shrink-0" />
            {v.name}
          </span>
        );
      })}
      <span className={cn(chip, 'shrink-0 px-2.5')}>
        <ChevronDown className="h-4 w-4" />
      </span>
    </div>
    <div role="tablist" aria-label="Views" className="flex min-w-0 flex-1 items-center gap-1.5">
      {shown.map((v) => {
        const Icon = VIEW_ICON[v.type];
        const on = v.id === current.id;
        return (
          <button
            key={v.id}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => onSelect(v.id)}
            className={cn(
              chip,
              on ? 'max-w-[60%] shrink-0 bg-brand-soft-2 text-foreground' : 'text-fg-2 shadow-[inset_0_0_0_1px_var(--border)] active:bg-hover'
            )}
          >
            <Icon className="h-4 w-4 shrink-0" />
            <span className="truncate">{v.name}</span>
          </button>
        );
      })}
    </div>
      {hidden.length > 0 && (
        <MenuRoot>
          <MenuTrigger aria-label={`${hidden.length} more ${hidden.length === 1 ? 'view' : 'views'}`} className={cn(chip, 'shrink-0 px-2.5 text-fg-2 shadow-[inset_0_0_0_1px_var(--border)]')}>
            <ChevronDown className="h-4 w-4" />
          </MenuTrigger>
          <MenuContent side="bottom" align="end" className="min-w-48 max-w-[calc(100vw-16px)]">
            {hidden.map((v) => {
              const Icon = VIEW_ICON[v.type];
              return (
                <MenuItem key={v.id} onClick={() => onSelect(v.id)} className="min-h-11">
                  <Icon className="h-4 w-4 text-fg-2" />
                  <span className="truncate">{v.name}</span>
                </MenuItem>
              );
            })}
          </MenuContent>
        </MenuRoot>
      )}
    </div>
    {only}
    </>
  );
};
