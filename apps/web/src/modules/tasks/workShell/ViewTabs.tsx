import React, { useLayoutEffect, useRef, useState } from 'react';
import { CalendarDays, ChartGantt, ChevronDown, Copy, Kanban, List, Pencil, Plus, Table2, Trash2 } from 'lucide-react';
import { MenuContent, MenuItem, MenuLabel, MenuGroup, MenuRoot, MenuSeparator, MenuTrigger } from '../../../components/ui/menu';
import { Tooltip } from '../../../components/ui/tooltip';
import { cn } from '../../../lib/cn';
import { useElementWidth } from '../../../lib/useElementWidth';
import { VIEW_TYPE_NAME, type WorkView, type WorkViewType } from './myWorkViews';

export const VIEW_ICON: Record<WorkViewType, React.FC<{ className?: string }>> = {
  table: Table2,
  board: Kanban,
  list: List,
  calendar: CalendarDays,
  timeline: ChartGantt,
};

const TYPES = Object.keys(VIEW_TYPE_NAME) as WorkViewType[];
// Room kept for ⌄ (more views) and +.
const CONTROLS = 76;
const tabClass = 'inline-flex h-8 max-w-48 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium';

const iconButton =
  'grid h-7 w-7 shrink-0 place-items-center rounded-md text-fg-3 transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

/** The tab name as a field, for a new view or Rename. Enter or leaving keeps it; Esc puts the old name back. */
const NameField: React.FC<{ value: string; onDone: (name: string | null) => void }> = ({ value, onDone }) => {
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(value);
  useLayoutEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  return (
    <input
      ref={input}
      value={draft}
      aria-label="View name"
      size={Math.max(4, draft.length)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => onDone(draft.trim() || null)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onDone(draft.trim() || null);
        if (e.key === 'Escape') {
          e.stopPropagation();
          onDone(null);
        }
      }}
      className="h-7 min-w-0 rounded-md bg-background px-1 text-[13px] font-medium text-foreground shadow-[inset_0_0_0_1px_var(--ring)] outline-none"
    />
  );
};

/** Left, Right, Home and End move between the view tabs, as in any tab list. */
const moveBetweenTabs = (event: React.KeyboardEvent<HTMLElement>) => {
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'));
  const at = tabs.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  const tab = tabs[(next + tabs.length) % tabs.length];
  tab.focus();
  tab.click();
};

export interface ViewTabsProps {
  views: WorkView[];
  current: WorkView;
  onSelect: (id: string) => void;
  onAdd: (type: WorkViewType) => string;
  onRename: (id: string, name: string) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
}

/** My work's views as tabs, like Notion: + adds one, the open tab's ⌄ renames, copies or deletes it. */
export const ViewTabs: React.FC<ViewTabsProps> = ({ views, current, onSelect, onAdd, onRename, onDuplicate, onDelete }) => {
  const [row, width] = useElementWidth<HTMLDivElement>();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const measure = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState<number[]>([]);
  useLayoutEffect(() => {
    const el = measure.current;
    if (el) setSizes([...el.children].map((c) => (c as HTMLElement).offsetWidth + 2));
  }, [views, current.id]);

  // One row only: as many tabs as fit, the open one always among them, the rest behind ⌄.
  let shown = views;
  if (width > 0 && sizes.length === views.length && sizes.reduce((a, b) => a + b, 0) + 32 > width) {
    const openAt = views.findIndex((v) => v.id === current.id);
    let left = width - CONTROLS - (sizes[openAt] ?? 0) - 24;
    shown = views.filter((_, i) => {
      if (i === openAt) return true;
      if (sizes[i] > left) return false;
      left -= sizes[i];
      return true;
    });
  }
  const hidden = views.filter((v) => !shown.includes(v));

  return (
    <div ref={row} className="relative flex min-w-0 flex-1 items-center gap-0.5">
      <div ref={measure} aria-hidden="true" className="pointer-events-none invisible absolute left-0 top-0 flex">
        {views.map((v) => {
          const Icon = VIEW_ICON[v.type];
          return (
            <span key={v.id} className={cn(tabClass, v.id === current.id && 'pr-8')}>
              <Icon className="h-4 w-4 shrink-0" />
              <span className="truncate">{v.name}</span>
            </span>
          );
        })}
      </div>
      <div role="tablist" aria-label="Views" onKeyDown={moveBetweenTabs} className="flex min-w-0 items-center gap-0.5">
        {shown.map((v) => {
          const Icon = VIEW_ICON[v.type];
          const on = v.id === current.id;
          return (
            <div
              key={v.id}
              className={cn(
                'relative flex h-10 shrink-0 items-center',
                on && 'after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground'
              )}
            >
              {renaming === v.id ? (
                <span className="flex items-center gap-1.5 px-2 text-foreground">
                  <Icon className="h-4 w-4 shrink-0" />
                  <NameField
                    value={v.name}
                    onDone={(name) => {
                      if (name) onRename(v.id, name);
                      setRenaming(null);
                    }}
                  />
                </span>
              ) : (
                <button
                  type="button"
                  role="tab"
                  aria-selected={on}
                  tabIndex={on ? 0 : -1}
                  onClick={() => onSelect(v.id)}
                  onDoubleClick={() => setRenaming(v.id)}
                  className={cn(
                    tabClass,
                    'transition-colors duration-150 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                    on ? 'text-foreground' : 'text-fg-3 hover:bg-hover hover:text-foreground'
                  )}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className="truncate">{v.name}</span>
                </button>
              )}
              {on && renaming !== v.id && (
                <MenuRoot open={menu} onOpenChange={setMenu}>
                  <MenuTrigger aria-label={`${v.name} view options`} className={cn(iconButton, '-ml-1 h-6 w-6')}>
                    <ChevronDown className="h-3.5 w-3.5" />
                  </MenuTrigger>
                  <MenuContent side="bottom" align="start" className="min-w-44">
                    <MenuItem onClick={() => setRenaming(v.id)}>
                      <Pencil className="h-4 w-4 text-fg-2" />
                      Rename
                    </MenuItem>
                    <MenuItem onClick={() => onDuplicate(v.id)}>
                      <Copy className="h-4 w-4 text-fg-2" />
                      Duplicate
                    </MenuItem>
                    <MenuSeparator />
                    <MenuItem destructive disabled={views.length === 1} onClick={() => onDelete(v.id)}>
                      <Trash2 className="h-4 w-4" />
                      Delete view
                    </MenuItem>
                  </MenuContent>
                </MenuRoot>
              )}
            </div>
          );
        })}
      </div>
      {hidden.length > 0 && (
        <MenuRoot>
          <MenuTrigger aria-label={`${hidden.length} more views`} className={cn(iconButton, 'inline-flex w-auto items-center gap-0.5 px-1.5 text-[13px] font-medium')}>
            {hidden.length}
            <ChevronDown className="h-3.5 w-3.5" />
          </MenuTrigger>
          <MenuContent side="bottom" align="start" className="min-w-48">
            {hidden.map((v) => {
              const Icon = VIEW_ICON[v.type];
              return (
                <MenuItem key={v.id} onClick={() => onSelect(v.id)}>
                  <Icon className="h-4 w-4 text-fg-2" />
                  <span className="truncate">{v.name}</span>
                </MenuItem>
              );
            })}
          </MenuContent>
        </MenuRoot>
      )}
      <MenuRoot>
        <Tooltip content="Add a view" side="bottom">
          <MenuTrigger aria-label="Add a view" className={iconButton}>
            <Plus className="h-4 w-4" />
          </MenuTrigger>
        </Tooltip>
        <MenuContent side="bottom" align="start" className="min-w-44">
          <MenuGroup>
            <MenuLabel>Add a view</MenuLabel>
            {TYPES.map((type) => {
              const Icon = VIEW_ICON[type];
              return (
                <MenuItem key={type} onClick={() => setRenaming(onAdd(type))}>
                  <Icon className="h-4 w-4 text-fg-2" />
                  {VIEW_TYPE_NAME[type]}
                </MenuItem>
              );
            })}
          </MenuGroup>
        </MenuContent>
      </MenuRoot>
    </div>
  );
};
