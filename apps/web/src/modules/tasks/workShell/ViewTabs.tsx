import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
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
const NameField: React.FC<{ value: string; onDone: (name: string | null, byKey: boolean) => void }> = ({ value, onDone }) => {
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(value);
  // Once only: the field going away after Enter blurs it too, which must not count as a click elsewhere.
  const done = useRef(false);
  const finish = (name: string | null, byKey: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(name, byKey);
  };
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
      onBlur={() => finish(draft.trim() || null, false)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(draft.trim() || null, true);
        if (e.key === 'Escape') {
          e.stopPropagation();
          finish(null, true);
        }
      }}
      className="h-7 min-w-0 max-w-48 rounded-md bg-background px-1 text-[13px] font-medium text-foreground shadow-[inset_0_0_0_1px_var(--ring)] outline-none"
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
  /** Bumped by the page after an action outside the tabs (Undo) to give the open tab the focus. */
  focusRequest?: number;
}

/** My work's views as tabs, like Notion: + adds one, the open tab's ⌄ renames, copies or deletes it. */
export const ViewTabs: React.FC<ViewTabsProps> = ({ views, current, onSelect, onAdd, onRename, onDuplicate, onDelete, focusRequest = 0 }) => {
  const [row, width] = useElementWidth<HTMLDivElement>();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const measure = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState<number[]>([]);
  const tablist = useRef<HTMLDivElement>(null);
  const tabs = useRef(new Map<string, HTMLButtonElement>());
  // Set when a menu action moves the focus itself, so the closing menu does not take it back.
  const handled = useRef(false);
  const focusTab = useRef(false);
  const keepFocus = () => !handled.current;
  // A menu that opens starts fresh: closing it without an action gives the focus back to its button.
  const opened = (open: boolean) => {
    if (open) handled.current = false;
  };
  const act = (fn: () => void) => {
    handled.current = true;
    focusTab.current = true;
    fn();
  };
  const startRename = (id: string) => {
    handled.current = true;
    setRenaming(id);
  };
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

  // After rename, duplicate, delete or Undo the keyboard focus goes to the tab that is open.
  useEffect(() => {
    if (focusRequest) focusTab.current = true;
  }, [focusRequest]);
  useEffect(() => {
    if (!focusTab.current || renaming) return;
    focusTab.current = false;
    // A toast gives the focus back to where it came from as the focus leaves it, which would undo ours; let it go first.
    const holder = document.activeElement;
    if (holder instanceof HTMLElement && holder.closest('[data-sonner-toaster]')) holder.blur();
    tablist.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  });

  // The open tab's ⌄ and the name field sit over their tab but outside the tab list, which holds only tabs.
  const anchorId = renaming ?? current.id;
  const [anchor, setAnchor] = useState<{ left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const tab = tabs.current.get(anchorId);
    const box = row.current;
    if (!tab || !box) return setAnchor(null);
    const t = tab.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    setAnchor((prev) => (prev && prev.left === t.left - b.left && prev.width === t.width ? prev : { left: t.left - b.left, width: t.width }));
  }, [anchorId, shown.length, width, sizes, row]);
  const renamingView = views.find((v) => v.id === renaming);
  const RenameIcon = renamingView ? VIEW_ICON[renamingView.type] : null;

  return (
    <div ref={row} className="relative flex min-w-0 flex-1 basis-80 items-center gap-0.5">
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
      <div ref={tablist} role="tablist" aria-label="Views" onKeyDown={moveBetweenTabs} className="flex min-w-0 items-center gap-0.5">
        {shown.map((v) => {
          const Icon = VIEW_ICON[v.type];
          const on = v.id === current.id;
          return (
            <button
              key={v.id}
              ref={(el) => {
                if (el) tabs.current.set(v.id, el);
                else tabs.current.delete(v.id);
              }}
              type="button"
              role="tab"
              aria-selected={on}
              tabIndex={on ? 0 : -1}
              onClick={() => onSelect(v.id)}
              onDoubleClick={() => setRenaming(v.id)}
              className={cn(
                tabClass,
                'relative my-1 shrink-0 transition-colors duration-150 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                on
                  ? 'pr-8 text-foreground after:absolute after:inset-x-1 after:-bottom-1 after:h-0.5 after:rounded-full after:bg-foreground'
                  : 'text-fg-3 hover:bg-hover hover:text-foreground',
                renaming === v.id && 'invisible'
              )}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span className="truncate">{v.name}</span>
            </button>
          );
        })}
      </div>
      {renamingView && RenameIcon && (
        <span className="absolute z-10 flex items-center gap-1.5 bg-background px-2 text-foreground" style={{ left: anchor?.left ?? 0 }}>
          <RenameIcon className="h-4 w-4 shrink-0" />
          <NameField
            key={renamingView.id}
            value={renamingView.name}
            onDone={(name, byKey) => {
              if (name) onRename(renamingView.id, name);
              // Enter or Esc return to the tab; a click elsewhere leaves the focus where the person put it.
              focusTab.current = byKey;
              setRenaming(null);
            }}
          />
        </span>
      )}
      {!renaming && (
        <MenuRoot
          open={menu}
          onOpenChange={(open) => {
            opened(open);
            setMenu(open);
          }}
        >
          <MenuTrigger
            aria-label={`Edit ${current.name} view`}
            className={cn(iconButton, 'absolute z-10 h-6 w-6')}
            style={{ left: anchor ? anchor.left + anchor.width - 28 : undefined }}
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </MenuTrigger>
          <MenuContent side="bottom" align="start" className="min-w-44" finalFocus={keepFocus}>
            <MenuItem onClick={() => startRename(current.id)}>
              <Pencil className="h-4 w-4 text-fg-2" />
              Rename
            </MenuItem>
            <MenuItem onClick={() => act(() => onDuplicate(current.id))}>
              <Copy className="h-4 w-4 text-fg-2" />
              Duplicate
            </MenuItem>
            <MenuSeparator />
            <MenuItem destructive disabled={views.length === 1} onClick={() => act(() => onDelete(current.id))}>
              <Trash2 className="h-4 w-4" />
              Delete view
            </MenuItem>
          </MenuContent>
        </MenuRoot>
      )}
      {hidden.length > 0 && (
        <MenuRoot>
          <MenuTrigger aria-label={`${hidden.length} more ${hidden.length === 1 ? 'view' : 'views'}`} className={cn(iconButton, 'inline-flex w-auto items-center gap-0.5 px-1.5 text-[13px] font-medium')}>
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
      <MenuRoot onOpenChange={opened}>
        <Tooltip content="Add a view" side="bottom">
          <MenuTrigger aria-label="Add a view" className={iconButton}>
            <Plus className="h-4 w-4" />
          </MenuTrigger>
        </Tooltip>
        <MenuContent side="bottom" align="start" className="min-w-44" finalFocus={keepFocus}>
          <MenuGroup>
            <MenuLabel>Add a view</MenuLabel>
            {TYPES.map((type) => {
              const Icon = VIEW_ICON[type];
              return (
                <MenuItem key={type} onClick={() => startRename(onAdd(type))}>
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
