import React, { useState } from 'react';
import { CalendarDays, ChartGantt, ChevronDown, CircleDashed, FolderKanban, Kanban, List, Plus, Table2 } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { ExpandingSearch } from '../../../components/ui/ExpandingSearch';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../../components/ui/menu';
import { cn } from '../../../lib/cn';
import type { TaskProject } from '../../../types/achilles';
import type { PhoneTaskGrouping } from '../PhoneTaskList';
import type { WorkView, WorkViewType } from './myWorkViews';

export const VIEW_ICON: Record<WorkViewType, React.FC<{ className?: string }>> = {
  table: Table2,
  board: Kanban,
  list: List,
  calendar: CalendarDays,
  timeline: ChartGantt,
};

const GROUP_TEXT: Record<PhoneTaskGrouping, string> = { due: 'Due date', status: 'Status', project: 'Project' };
const GROUP_ICON: Record<PhoneTaskGrouping, React.FC<{ className?: string }>> = {
  due: CalendarDays,
  status: CircleDashed,
  project: FolderKanban,
};

const pickClass =
  'inline-flex h-7 max-w-48 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium text-foreground transition-colors duration-150 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

/** One choice inside the filter sentence: a soft highlight that opens a menu, never a bordered field. */
const SentencePick: React.FC<{
  label: string;
  icon: React.ReactNode;
  value: string;
  options: { value: string; label: string; icon: React.ReactNode }[];
  onChange: (value: string) => void;
  set?: boolean;
  ariaLabel: string;
}> = ({ label, icon, value, options, onChange, set, ariaLabel }) => {
  const [open, setOpen] = useState(false);
  return (
    <MenuRoot open={open} onOpenChange={setOpen}>
      <MenuTrigger aria-label={`${ariaLabel}: ${label}`} className={cn(pickClass, set ? 'bg-brand-soft hover:bg-brand-soft-2' : 'bg-hover hover:bg-brand-soft')}>
        <span className="inline-flex shrink-0 text-fg-2">{icon}</span>
        <span className="truncate">{label}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
      </MenuTrigger>
      <MenuContent side="bottom" align="end" className="min-w-48">
        <MenuRadioGroup
          value={value}
          onValueChange={(next: string) => {
            onChange(next);
            setOpen(false);
          }}
        >
          {options.map((o) => (
            <MenuRadioItem key={o.value} value={o.value}>
              <span className="inline-flex w-4 shrink-0 justify-center text-fg-2">{o.icon}</span>
              <span className="truncate">{o.label}</span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </MenuRoot>
  );
};

const ProjectDot: React.FC<{ color: string }> = ({ color }) => (
  <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} aria-hidden="true" />
);

/** "Work in [project] by [grouping]": the current view's filters, written as a sentence. */
const FilterSentence: React.FC<{ view: WorkView; projects: TaskProject[]; onChange: (patch: Partial<WorkView>) => void }> = ({
  view,
  projects,
  onChange,
}) => {
  const project = projects.find((p) => p.id === view.projectId);
  const folder = <FolderKanban className="h-3.5 w-3.5" />;
  const GroupIcon = GROUP_ICON[view.group];
  return (
    <div className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-[13px] text-fg-3">
      <span>Work in</span>
      <SentencePick
        ariaLabel="Project"
        label={project?.name ?? 'All projects'}
        icon={project ? <ProjectDot color={project.color} /> : folder}
        set={!!project}
        value={view.projectId ?? 'all'}
        options={[
          { value: 'all', label: 'All projects', icon: folder },
          ...projects.filter((p) => p.status !== 'archived').map((p) => ({ value: p.id, label: p.name, icon: <ProjectDot color={p.color} /> })),
        ]}
        onChange={(v) => onChange({ projectId: v === 'all' ? null : v })}
      />
      {view.type === 'board' ? (
        <span>by status</span>
      ) : view.type === 'table' || view.type === 'list' ? (
        <>
          <span>by</span>
          <SentencePick
            ariaLabel="Group by"
            label={GROUP_TEXT[view.group]}
            icon={<GroupIcon className="h-3.5 w-3.5" />}
            value={view.group}
            options={(Object.keys(GROUP_TEXT) as PhoneTaskGrouping[]).map((g) => {
              const Icon = GROUP_ICON[g];
              return { value: g, label: GROUP_TEXT[g], icon: <Icon className="h-3.5 w-3.5" /> };
            })}
            onChange={(v) => onChange({ group: v as PhoneTaskGrouping })}
          />
        </>
      ) : view.type === 'calendar' ? (
        <span>on due date</span>
      ) : (
        <span>from start to due date</span>
      )}
    </div>
  );
};

export interface MyWorkHeaderProps {
  title: string;
  count: number;
  query: string;
  onQuery: (q: string) => void;
  onCreate: () => void;
  views: WorkView[];
  current: WorkView;
  onSelect: (id: string) => void;
  onChangeView: (patch: Partial<WorkView>) => void;
  projects: TaskProject[];
}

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

/** Title, search and New work on one row; the view tabs and the view's filter sentence under it. */
export const MyWorkHeader: React.FC<MyWorkHeaderProps> = ({ title, count, query, onQuery, onCreate, views, current, onSelect, onChangeView, projects }) => (
  <div className="shrink-0 px-6 pt-4 @container/head">
    <div className="flex items-center gap-2">
      <div className="flex min-w-0 flex-1 items-baseline gap-2">
        <h1 className="truncate text-lg font-semibold tracking-[-0.02em] text-foreground">{title}</h1>
        <span className="text-[13px] tabular-nums text-fg-3">{count}</span>
      </div>
      <ExpandingSearch value={query} onChange={onQuery} label="Search my work" />
      <Button type="button" size="sm" onClick={onCreate} className="h-8">
        <Plus className="h-4 w-4" />
        New work
      </Button>
    </div>
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 shadow-[inset_0_-1px_0_var(--border)]">
      <div role="tablist" aria-label="Views" onKeyDown={moveBetweenTabs} className="flex min-w-0 items-center gap-1">
        {views.map((v) => {
          const Icon = VIEW_ICON[v.type];
          const on = v.id === current.id;
          return (
            <button
              key={v.id}
              type="button"
              role="tab"
              aria-selected={on}
              tabIndex={on ? 0 : -1}
              onClick={() => onSelect(v.id)}
              className={cn(
                'relative inline-flex h-10 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-[13px] font-medium transition-colors duration-150 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                on ? 'text-foreground after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground' : 'text-fg-3 hover:text-foreground'
              )}
            >
              <Icon className="h-4 w-4" />
              {v.name}
            </button>
          );
        })}
      </div>
      <div className="ml-auto flex h-10 items-center">
        <FilterSentence view={current} projects={projects} onChange={onChangeView} />
      </div>
    </div>
  </div>
);
