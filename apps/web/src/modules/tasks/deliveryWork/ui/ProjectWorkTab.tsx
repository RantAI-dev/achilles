import React, { useMemo, useState } from 'react';
import { ChevronsUpDown, Columns3, List, ListFilter, Plus, Users, Zap } from 'lucide-react';
import { SegmentedControl } from '../../../../components/ui/SegmentedControl';
import { useAchilles } from '../../../../store/AchillesContext';
import type { TaskItem, TaskStatus } from '../../../../types/achilles';
import { AllWorkBoard } from '../../registryWork/AllWorkBoard';
import { useWorkPrefs } from '../../registryWork/useWorkPrefs';
import { buildOutline, foldableItems, outlineProgress, useOutlineFold, WorkOutline } from '../../workOutline';
import { getApproval, isItemActive, isItemDone, teamIdentity } from '../items';
import type { AddWorkDefaults, ProjectTabProps } from './context';
import { projectOutlineItems, riskHeadline } from './projectOutline';
import { type DialogAction, ProjectWorkMenu } from './ProjectWorkMenu';
import { ApprovalHistoryDialog, DeliveryRisksDialog, RiskBanner } from './ProjectWorkPanels';
import { EmptyState, FormError, GhostButton, ReadOnlyNote, SecondaryButton } from './shared';
import { useProjectWorkActions } from './useProjectWorkActions';
import { AddWorkDialog, ApprovalDialog, ItemEditDialog, ReopenDialog } from './WorkItemDialogs';

const FilterSelect: React.FC<{
  label: string;
  icon: React.ReactNode;
  value: string;
  options: readonly (readonly [string, string])[];
  onChange: (value: string) => void;
}> = ({ label, icon, value, options, onChange }) => (
  <label className="flex h-9 min-w-0 items-center gap-1.5 rounded-md pl-1.5 text-fg-2 hover:bg-hover focus-within:ring-2 focus-within:ring-ring/40">
    {icon}
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className="h-full max-w-36 cursor-pointer truncate rounded-md bg-transparent pr-1 text-[13px] text-foreground outline-none max-lg:max-w-20 max-sm:max-w-24"
    >
      {options.map(([key, text]) => <option key={key} value={key}>{text}</option>)}
    </select>
  </label>
);

const PRIORITIES = [['all', 'Priority'], ['urgent', 'Urgent'], ['high', 'High'], ['medium', 'Medium'], ['low', 'Low']] as const;
const linkButton =
  'inline-flex min-h-9 items-center gap-1.5 rounded-md px-1.5 text-[13px] font-medium text-(--link) hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer';

export const ProjectWorkTab: React.FC<ProjectTabProps> = (tab) => {
  const { props, project, scopedItems, allItems, delivery, users, orgTeams, health, onClassic, addWork, onAddWork } = tab;
  const { getUserById } = useAchilles();
  const { state: prefs } = useWorkPrefs();
  const actions = useProjectWorkActions(tab);
  const { active, canAddWork, canEdit } = actions;
  const fold = useOutlineFold(`${tab.personaKey}:${project.id}`);
  const [view, setView] = useState<'List' | 'Board'>('List');
  const [teamFilter, setTeamFilter] = useState('all');
  const [priorityFilter, setPriorityFilter] = useState('all');
  const [risksOpen, setRisksOpen] = useState(false);
  const [editItem, setEditItem] = useState<TaskItem | null>(null);
  const [reopenItem, setReopenItem] = useState<TaskItem | null>(null);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [approvalState, setApprovalState] = useState<{ item: TaskItem; action: DialogAction } | null>(null);
  const [error, setError] = useState('');

  const teamOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of scopedItems) {
      const identity = teamIdentity(item, delivery, orgTeams);
      map.set(identity.key, identity.key === 'unassigned' ? 'No team' : identity.label);
    }
    return [['all', 'All teams'] as const, ...[...map].sort((a, b) => a[1].localeCompare(b[1]))];
  }, [scopedItems, delivery, orgTeams]);

  const sorted = useMemo(
    () => scopedItems.filter(isItemActive).sort((a, b) =>
      (a.dueDate || '9999').localeCompare(b.dueDate || '9999') || (a.key ?? a.title).localeCompare(b.key ?? b.title, undefined, { numeric: true })),
    [scopedItems],
  );
  const filtered = teamFilter !== 'all' || priorityFilter !== 'all';
  const matches = useMemo(
    () => sorted.filter((item) =>
      (priorityFilter === 'all' || item.priority === priorityFilter) &&
      (teamFilter === 'all' || teamIdentity(item, delivery, orgTeams).key === teamFilter)),
    [sorted, delivery, orgTeams, priorityFilter, teamFilter],
  );
  const rows = projectOutlineItems(sorted, tab, prefs.customTypes, canAddWork);
  const matchIds = new Set(matches.map((item) => item.id));
  const nodes = buildOutline(rows.filter((row) => matchIds.has(row.id)), rows);
  const foldable = foldableItems(nodes);
  const progress = outlineProgress(rows);
  const byId = new Map(scopedItems.map((item) => [item.id, item]));
  const nestable = rows.filter((row) => row.canAddChild && !(row.parentId && byId.get(row.parentId)?.issueType !== 'epic'));

  const open = (id: string) => props.open({ kind: 'item', id });
  const run = (item: TaskItem, problem: string | null) => setError(problem ? `${item.key ?? item.title}: ${problem}` : '');
  const move = (id: string, status: TaskStatus) => {
    const item = byId.get(id);
    if (!item) return;
    // Finished work goes back only with a reason, on the board as in the list.
    if (isItemDone(item, delivery) && canEdit(item) && !getApproval(item, delivery)) setReopenItem(item);
    else run(item, actions.advance(item, status));
  };
  const historyItem = historyId ? byId.get(historyId) ?? null : null;
  const add = (defaults: AddWorkDefaults = {}) => onAddWork(defaults);

  return (
    <div className="space-y-3 py-2">
      {health.visibleCauses.length > 0 && (
        <RiskBanner headline={riskHeadline(health.visibleCauses, tab)} onReview={() => setRisksOpen(true)} />
      )}
      {!active && (
        <ReadOnlyNote>
          {delivery.status === 'archived' || project.status === 'archived'
            ? 'Archived projects are read-only.'
            : delivery.status === 'accepted'
              ? 'Accepted projects are read-only. Reopen the project from Controls to change delivery.'
              : 'This project is read-only.'}
        </ReadOnlyNote>
      )}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <FilterSelect label="Filter by team" icon={<Users className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
          value={teamFilter} options={teamOptions} onChange={setTeamFilter} />
        <FilterSelect label="Filter by priority" icon={<ListFilter className="h-3.5 w-3.5 shrink-0 sm:max-lg:hidden" aria-hidden="true" />}
          value={priorityFilter} options={PRIORITIES} onChange={setPriorityFilter} />
        <div className="ml-auto flex items-center gap-1 max-sm:w-full">
          {onClassic && <GhostButton onClick={onClassic} className="text-fg-2 hover:text-foreground max-sm:ml-auto">Sprints &amp; backlog</GhostButton>}
          {view === 'List' && !filtered && foldable.length > 0 && (
            <button
              type="button"
              onClick={() => fold.toggleAll(foldable)}
              aria-label="Expand or collapse all"
              title="Expand or collapse all"
              className="grid h-9 w-9 place-items-center rounded-md text-fg-2 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer max-sm:order-last"
            >
              <ChevronsUpDown className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
          <span className="max-sm:order-first">
            <SegmentedControl
              ariaLabel="View"
              size="sm"
              value={view}
              onValueChange={setView}
              options={[
                { value: 'List', label: 'List', icon: <List className="h-3.5 w-3.5" /> },
                { value: 'Board', label: 'Board', icon: <Columns3 className="h-3.5 w-3.5" /> },
              ]}
            />
          </span>
        </div>
      </div>
      <FormError>{error}</FormError>

      {sorted.length === 0 ? (
        <EmptyState action={canAddWork ? <SecondaryButton onClick={() => add()}>Add work</SecondaryButton> : undefined}>
          No work yet. Add a task or start with an epic.
        </EmptyState>
      ) : matches.length === 0 ? (
        <EmptyState
          action={<SecondaryButton onClick={() => { setTeamFilter('all'); setPriorityFilter('all'); }}>Clear filters</SecondaryButton>}
        >
          No work matches these filters.
        </EmptyState>
      ) : view === 'Board' ? (
        <AllWorkBoard
          items={matches.filter((item) => item.issueType !== 'epic')}
          allItems={allItems}
          projects={props.projects}
          getUser={getUserById}
          customTypes={prefs.customTypes}
          onOpen={open}
          onMove={move}
        />
      ) : (
        <WorkOutline
          label="Project work"
          nodes={nodes}
          fold={filtered ? { ...fold, isFolded: () => false } : fold}
          onOpen={open}
          onAddChild={canAddWork ? (row) => add({ parentId: row.id, teamId: byId.get(row.id)?.teamId }) : undefined}
          renderMenu={(row) => {
            const item = byId.get(row.id)!;
            return (
              <ProjectWorkMenu
                item={item}
                tab={tab}
                canEdit={canEdit(item)}
                onOpen={() => open(item.id)}
                onEdit={() => setEditItem(item)}
                onAdvance={(to) => run(item, actions.advance(item, to))}
                onReopen={() => setReopenItem(item)}
                onApprove={() => run(item, actions.approve(item))}
                onDecide={(action) => setApprovalState({ item, action })}
                onHistory={() => setHistoryId(item.id)}
                onAddChild={canAddWork && row.canAddChild ? () => add({ parentId: item.id, teamId: item.teamId }) : undefined}
              />
            );
          }}
        />
      )}

      {sorted.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {canAddWork && (
            <>
              <button type="button" className={linkButton} onClick={() => add()}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                Add work
              </button>
              <button type="button" className={linkButton} onClick={() => add({ issueType: 'epic' })}>
                <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                New epic
              </button>
            </>
          )}
          <span className="ml-auto text-xs tabular-nums text-fg-2" title="Finished deliverables. Subtasks count under their item.">
            {`${progress.done}/${progress.total}`}
            <span className="sr-only"> deliverables done</span>
          </span>
        </div>
      )}

      <DeliveryRisksDialog open={risksOpen} onOpenChange={setRisksOpen} projectName={project.name}
        causes={health.visibleCauses} items={scopedItems} onOpenItem={open} />
      <ApprovalHistoryDialog item={historyItem} approval={historyItem && getApproval(historyItem, delivery)}
        onOpenChange={(value) => { if (!value) setHistoryId(null); }} />
      <AddWorkDialog
        open={addWork !== null}
        onOpenChange={(value) => { if (!value) onAddWork(null); }}
        defaults={addWork ?? undefined}
        orgTeams={orgTeams}
        users={users}
        parents={nestable}
        leadId={project.leadId}
        onCreate={(payload) => {
          const problem = actions.createWork(payload);
          if (!problem && payload.parentId) fold.setFolded(payload.parentId, false);
          return problem;
        }}
      />
      <ItemEditDialog
        open={editItem !== null}
        onOpenChange={(value) => { if (!value) setEditItem(null); }}
        item={editItem}
        users={users}
        onSave={(patch) => (editItem ? actions.saveItem(editItem, patch) : 'This item is no longer available.')}
      />
      <ReopenDialog
        open={reopenItem !== null}
        onOpenChange={(value) => { if (!value) setReopenItem(null); }}
        item={reopenItem}
        onConfirm={(reason) => (reopenItem ? actions.reopen(reopenItem, reason) : 'This item is no longer available.')}
      />
      <ApprovalDialog
        open={approvalState !== null}
        onOpenChange={(value) => { if (!value) setApprovalState(null); }}
        item={approvalState?.item ?? null}
        action={approvalState?.action ?? null}
        onConfirm={(action, note) =>
          approvalState ? actions.applyApproval(approvalState.item, action, note) : 'This approval is no longer available.'}
      />
    </div>
  );
};
