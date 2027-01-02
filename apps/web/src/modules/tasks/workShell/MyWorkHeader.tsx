import React, { useState } from 'react';
import { AppWindow, CalendarDays, ChevronDown, CircleDashed, FolderKanban, Maximize, Megaphone, MoreHorizontal, PanelRight, Plus, UserRound } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { ExpandingSearch } from '../../../components/ui/ExpandingSearch';
import { MenuContent, MenuGroup, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../../components/ui/menu';
import { Tooltip } from '../../../components/ui/tooltip';
import { PEEK_MODES, setPeekMode, usePeekMode, type PeekMode } from '../workDetail/workPeek';
import { cn } from '../../../lib/cn';
import type { TaskProject } from '../../../types/achilles';
import type { PhoneTaskGrouping } from '../PhoneTaskList';
import type { WorkView } from './myWorkViews';
import { ViewTabs, type ViewTabsProps } from './ViewTabs';

const GROUP_TEXT: Record<PhoneTaskGrouping, string> = { due: 'Due date', status: 'Status', project: 'Project', assignee: 'Assignee' };
const GROUP_ICON: Record<PhoneTaskGrouping, React.FC<{ className?: string }>> = {
  due: CalendarDays,
  status: CircleDashed,
  project: FolderKanban,
  assignee: UserRound,
};
const MY_GROUPS: PhoneTaskGrouping[] = ['due', 'status', 'project'];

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
const FilterSentence: React.FC<{
  view: WorkView;
  projects: TaskProject[];
  groupings: PhoneTaskGrouping[];
  onChange: (patch: Partial<WorkView>) => void;
}> = ({ view, projects, groupings, onChange }) => {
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
            options={groupings.map((g) => {
              const Icon = GROUP_ICON[g];
              return { value: g, label: GROUP_TEXT[g], icon: <Icon className="h-3.5 w-3.5" /> };
            })}
            onChange={(v) => onChange({ group: v as PhoneTaskGrouping })}
          />
        </>
      ) : view.type === 'calendar' && view.dateField ? (
        <>
          <span>on</span>
          <SentencePick
            ariaLabel="Calendar date"
            label={view.dateField === 'publish' ? 'Publish date' : 'Due date'}
            icon={view.dateField === 'publish' ? <Megaphone className="h-3.5 w-3.5" /> : <CalendarDays className="h-3.5 w-3.5" />}
            value={view.dateField}
            options={[
              { value: 'publish', label: 'Publish date', icon: <Megaphone className="h-3.5 w-3.5" /> },
              { value: 'due', label: 'Due date', icon: <CalendarDays className="h-3.5 w-3.5" /> },
            ]}
            onChange={(v) => onChange({ dateField: v as 'due' | 'publish' })}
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

const PEEK: Record<PeekMode, { label: string; icon: React.FC<{ className?: string }> }> = {
  side: { label: 'Side peek', icon: PanelRight },
  center: { label: 'Center peek', icon: AppWindow },
  page: { label: 'Full page', icon: Maximize },
};

/** "Open work in" side, center or full page: a group for any ⋯ menu over work. */
export const PeekModeGroup: React.FC<{ onPicked?: () => void }> = ({ onPicked }) => {
  const mode = usePeekMode();
  return (
    <MenuGroup>
      <MenuLabel>Open work in</MenuLabel>
      <MenuRadioGroup
        value={mode}
        onValueChange={(v: string) => {
          setPeekMode(v as PeekMode);
          onPicked?.();
        }}
      >
        {PEEK_MODES.map((m) => {
          const Icon = PEEK[m].icon;
          return (
            <MenuRadioItem key={m} value={m}>
              <Icon className="h-4 w-4 text-fg-2" />
              {PEEK[m].label}
            </MenuRadioItem>
          );
        })}
      </MenuRadioGroup>
    </MenuGroup>
  );
};

/** ⋯: how a work item opens. */
const MoreMenu: React.FC = () => {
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
        <PeekModeGroup onPicked={() => setOpen(false)} />
      </MenuContent>
    </MenuRoot>
  );
};

export interface MyWorkHeaderProps extends ViewTabsProps {
  title: string;
  count: number;
  query: string;
  onQuery: (q: string) => void;
  onCreate: () => void;
  onChangeView: (patch: Partial<WorkView>) => void;
  projects: TaskProject[];
}

/** Title, search and New work on one row; the view tabs and the view's filter sentence under it. */
export const MyWorkHeader: React.FC<MyWorkHeaderProps> = ({ title, count, query, onQuery, onCreate, onChangeView, projects, ...tabs }) => (
  <div className="shrink-0 px-6 pt-4 @container/head">
    <div className="flex items-center gap-2">
      <div className="flex min-w-0 flex-1 items-baseline gap-2">
        <h1 className="truncate text-lg font-semibold tracking-[-0.02em] text-foreground">{title}</h1>
        <span className="text-[13px] tabular-nums text-fg-3">{count}</span>
      </div>
      <ExpandingSearch value={query} onChange={onQuery} label="Search my work" />
      <MoreMenu />
      <Button type="button" size="sm" onClick={onCreate} className="h-8">
        <Plus className="h-4 w-4" />
        New work
      </Button>
    </div>
    <ViewRow {...tabs} projects={projects} onChangeView={onChangeView} groupings={MY_GROUPS} />
  </div>
);

export interface ViewRowProps extends ViewTabsProps {
  projects: TaskProject[];
  onChangeView: (patch: Partial<WorkView>) => void;
  /** The groupings a table or list may offer here. */
  groupings: PhoneTaskGrouping[];
}

/** The view tabs, with the open view's filter sentence on the right; shared by My work and team pages. */
export const ViewRow: React.FC<ViewRowProps> = ({ projects, onChangeView, groupings, ...tabs }) => (
  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 shadow-[inset_0_-1px_0_var(--border)]">
    <ViewTabs {...tabs} />
    <div className="ml-auto flex h-10 items-center">
      <FilterSentence view={tabs.current} projects={projects} groupings={groupings} onChange={onChangeView} />
    </div>
  </div>
);
