import React from 'react';
import { ChevronDown } from 'lucide-react';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../../components/ui/menu';
import { cn } from '../../../lib/cn';
import type { PhoneTaskGrouping } from '../PhoneTaskList';
import type { WorkView } from './myWorkViews';
import { VIEW_ICON } from './ViewTabs';

// Three chips fit one row on a 375 px phone; the rest wait behind ⌄.
const ROOM = 3;

/** The views a phone can show: a timeline needs a wide screen, so it stays on the desktop. */
export const phoneViews = (views: WorkView[]) => views.filter((v) => v.type !== 'timeline');

/** The phone list's sections for a view: a board by status, a calendar by day, a table by its own grouping. */
export const phoneGrouping = (view: WorkView): PhoneTaskGrouping =>
  view.type === 'board' ? 'status' : view.type === 'calendar' ? 'due' : view.group;

const chip =
  'inline-flex h-9 min-w-0 shrink items-center gap-1.5 rounded-full px-3 text-sm font-medium transition-[transform,background-color,color] duration-150 active:scale-[0.96] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** My work's views as one row of chips on a phone; the open one is always in the row. */
export const PhoneViewChips: React.FC<{ views: WorkView[]; current: WorkView; onSelect: (id: string) => void }> = ({ views, current, onSelect }) => {
  if (views.length < 2) return null;
  let shown = views.slice(0, ROOM);
  if (!shown.includes(current)) shown = [...shown.slice(0, ROOM - 1), current];
  const hidden = views.filter((v) => !shown.includes(v));
  return (
    <div role="tablist" aria-label="Views" className="mt-3 flex items-center gap-1.5">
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
            className={cn(chip, on ? 'bg-brand-soft-2 text-foreground' : 'text-fg-2 shadow-[inset_0_0_0_1px_var(--border)] active:bg-hover')}
          >
            <Icon className="h-4 w-4 shrink-0" />
            <span className="truncate">{v.name}</span>
          </button>
        );
      })}
      {hidden.length > 0 && (
        <MenuRoot>
          <MenuTrigger aria-label={`${hidden.length} more views`} className={cn(chip, 'shrink-0 px-2.5 text-fg-2 shadow-[inset_0_0_0_1px_var(--border)]')}>
            <ChevronDown className="h-4 w-4" />
          </MenuTrigger>
          <MenuContent side="bottom" align="end" className="min-w-48">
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
  );
};
