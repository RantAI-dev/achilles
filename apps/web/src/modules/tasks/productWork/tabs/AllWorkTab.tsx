import React, { useMemo, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import type { TaskIssueType, TaskItem, TaskPriority } from '../../../../types/achilles';
import { productWorkRows, type ProductWorkRow } from '../model/membership';
import { featureById } from '../model/catalog';
import { useProductWorkStore } from '../store';
import {
  CheckField,
  DialogFooter,
  EmptyState,
  ErrorText,
  ISSUE_TYPE_LABEL,
  SelectField,
  TASK_STATUS_LABEL,
  TextField,
} from '../ui/shared';
import type { TabBase } from '../ui/types';
import { useAchilles } from '../../../../store/AchillesContext';
import { useDemoWorkNotifier } from '../../registryWork/demoWorkNotify';
import { workTableRow } from '../../registryWork/AllWorkList';
import { useWorkPrefs } from '../../registryWork/useWorkPrefs';
import { isTaskArchived } from '../../registryWork/workRules';
import { buildOutline, useOutlineFold, WorkOutline, type OutlineColumn } from '../../workOutline';

export const AllWorkTab: React.FC<
  TabBase & { onOpenFeature: (id: string) => void }
> = (props) => {
  const {
    productKey,
    productName,
    workspace,
    canManage,
    archived,
    teams,
    items,
    projects,
    getUser,
    users,
    currentUser,
    addTask,
    viewerId,
    open,
    onOpenFeature,
  } = props;
  const app = useAchilles();
  const notifier = useDemoWorkNotifier();
  const { state: prefs } = useWorkPrefs();
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all');
  const [creating, setCreating] = useState(false);
  const rows = productWorkRows(workspace, teams, productKey, items, projects);
  const projectMap = new Map(projects.map((project) => [project.id, project]));
  const normalized = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      rows.filter((row) => {
        if (!showArchived && row.archived) return false;
        if (statusFilter !== 'all') {
          const open = row.task.status !== 'done' && row.task.status !== 'declined';
          if (statusFilter === 'open' && !open) return false;
          if (statusFilter === 'done' && open) return false;
          if (statusFilter !== 'open' && statusFilter !== 'done' && row.task.status !== statusFilter) {
            return false;
          }
        }
        if (!normalized) return true;
        const project = row.task.projectId ? projectMap.get(row.task.projectId) : undefined;
        return [
          row.task.key ?? '',
          row.task.title,
          row.task.notes ?? '',
          ISSUE_TYPE_LABEL[row.task.issueType ?? 'task'],
          TASK_STATUS_LABEL[row.task.status],
          project?.name ?? '',
          row.task.assigneeId ? getUser(row.task.assigneeId).name : 'Unassigned',
        ]
          .join(' ')
          .toLowerCase()
          .includes(normalized);
      }),
    [rows, showArchived, statusFilter, normalized, projectMap, getUser]
  );

  const rowContext = { allItems: items, projects, teams: app.teams, getUser, customTypes: prefs.customTypes };
  const fold = useOutlineFold(`product-work|${productKey}|${viewerId}`);
  const narrowed = !!normalized || statusFilter !== 'all';
  // An epic outside the product still shows, greyed, above the work that is in it.
  const pool = items.filter((task) => showArchived || !isTaskArchived(task, projects));
  const toRow = (task: TaskItem) => workTableRow(task, rowContext);
  const byId = new Map(filtered.map((row) => [row.task.id, row]));
  const inHiddenProject = (row: ProductWorkRow) => row.reasons.projectIds.some((id) => !projectMap.has(id));
  // A linked project is the usual reason and has its own column; only the others need saying.
  const hasOwnLink = (row: ProductWorkRow) =>
    row.reasons.direct || row.reasons.featureIds.length > 0 || inHiddenProject(row) || row.archived;
  const linkColumn: OutlineColumn = {
    key: 'link',
    label: 'Linked by',
    width: 132,
    render: ({ id }) => {
      const row = byId.get(id);
      if (!row) return null;
      if (!hasOwnLink(row)) return 'Project';
      return (
        <span className="flex min-w-0 flex-wrap gap-x-2.5 gap-y-0.5 whitespace-normal">
          {row.reasons.direct && <span>Linked directly</span>}
          {row.reasons.featureIds.map((featureId) => (
            <button
              key={featureId}
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onOpenFeature(featureId);
              }}
              className="rounded-sm text-left underline decoration-border underline-offset-2 outline-none cursor-pointer hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              {featureById(workspace, featureId)?.name ?? 'Feature'}
            </button>
          ))}
          {inHiddenProject(row) && <span>In a project you cannot see</span>}
          {row.archived && <span>Archived project</span>}
        </span>
      );
    },
  };

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-foreground">
          All work{' '}
          <span className="text-sm font-normal tabular-nums text-muted-foreground">
            {filtered.length}
          </span>
        </h2>
        <Button
          type="button"
          size="sm"
          disabled={!canManage || archived}
          title={!canManage ? 'View only — ask a product manager to create work.' : undefined}
          onClick={() => setCreating(true)}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          New work
        </Button>
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="min-w-[180px] flex-1 md:max-w-xs">
          <label htmlFor="all-work-search" className="sr-only">
            Search work
          </label>
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              id="all-work-search"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Key, title, project or assignee"
              className="h-9 w-full min-w-0 rounded-md border border-input bg-background pl-8 pr-3 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/30"
            />
          </div>
        </div>
        <div className="w-[150px] min-w-0">
          <SelectField
            label="Status"
            hideLabel
            value={statusFilter}
            onChange={setStatusFilter}
            options={[
              { value: 'all', label: 'All statuses' },
              { value: 'open', label: 'Open' },
              { value: 'todo', label: 'To do' },
              { value: 'in_progress', label: 'In progress' },
              { value: 'in_review', label: 'In review' },
              { value: 'done', label: 'Done' },
              { value: 'backlog', label: 'Backlog' },
            ]}
          />
        </div>
        <div className="flex h-9 items-center">
          <CheckField
            label="Show archived projects"
            checked={showArchived}
            onCheckedChange={setShowArchived}
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          title={rows.length === 0 ? 'No work linked to this product' : 'No work matches these filters'}
          description={
            rows.length === 0
              ? 'Create work here, link a project, or link work to a feature.'
              : 'Clear a filter to see the product work again.'
          }
          action={
            rows.length === 0 ? (
              <Button
                type="button"
                size="sm"
                disabled={!canManage || archived}
                onClick={() => setCreating(true)}
              >
                New work
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setQuery('');
                  setStatusFilter('all');
                  setShowArchived(false);
                }}
              >
                Reset filters
              </Button>
            )
          }
        />
      ) : (
        <WorkOutline
          label="Product work"
          nodes={buildOutline(filtered.map((row) => toRow(row.task)), pool.map(toRow))}
          fold={narrowed ? { ...fold, isFolded: () => false } : fold}
          showProject
          onOpen={(id) => open({ kind: 'item', id })}
          columns={filtered.some(hasOwnLink) ? [linkColumn] : []}
        />
      )}

      {creating && (
        <CreateWorkDialog
          open={creating}
          onClose={() => setCreating(false)}
          projectOptions={projects.filter((project) => project.status !== 'archived')}
          users={users}
          currentUser={currentUser}
          onCreated={(input) => {
            const id = addTask({
              title: input.title,
              issueType: input.issueType,
              priority: input.priority,
              projectId: input.projectId || undefined,
              assigneeId: input.assigneeId || null,
              dueDate: input.dueDate || undefined,
              status: 'todo',
              notes: input.notes,
              sourceType: 'personal',
              sourceLabel: `Product · ${productName}`,
              sourceModule: 'tasks',
              sourceEntityId: productKey,
            });
            useProductWorkStore.getState().linkItemDirect(viewerId, productKey, id);
            if (id) notifier.notifyCreated(id, { title: input.title, projectId: input.projectId || undefined, assigneeId: input.assigneeId || null });
            setCreating(false);
          }}
        />
      )}
    </div>
  );
};

const CreateWorkDialog: React.FC<{
  open: boolean;
  onClose: () => void;
  projectOptions: TabBase['projects'];
  users: TabBase['users'];
  currentUser: TabBase['currentUser'];
  onCreated: (input: {
    title: string;
    issueType: TaskIssueType;
    priority: TaskPriority;
    projectId: string;
    assigneeId: string;
    dueDate: string;
    notes: string;
  }) => void;
}> = ({ open, onClose, projectOptions, users, currentUser, onCreated }) => {
  const [title, setTitle] = useState('');
  const [issueType, setIssueType] = useState<TaskIssueType>('task');
  const [priority, setPriority] = useState<TaskPriority>('medium');
  const [projectId, setProjectId] = useState('');
  const [assigneeId, setAssigneeId] = useState(currentUser.id);
  const [dueDate, setDueDate] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const activeUsers = users.filter((user) => user.orgRole !== 'guest');
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title="New work" className="max-w-lg">
        <div className="max-h-[70vh] space-y-3 overflow-y-auto px-5 py-4">
          <TextField label="Title" value={title} onChange={setTitle} required />
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <SelectField
              label="Project"
              value={projectId}
              onChange={setProjectId}
              options={[
                { value: '', label: 'No project' },
                ...projectOptions.map((project) => ({
                  value: project.id,
                  label: `${project.key} · ${project.name}`,
                })),
              ]}
            />
            <SelectField
              label="Type"
              value={issueType}
              onChange={(value) => setIssueType(value as TaskIssueType)}
              options={[
                { value: 'task', label: 'Task' },
                { value: 'story', label: 'Story' },
                { value: 'bug', label: 'Bug' },
                { value: 'epic', label: 'Epic' },
              ]}
            />
            <SelectField
              label="Priority"
              value={priority}
              onChange={(value) => setPriority(value as TaskPriority)}
              options={[
                { value: 'urgent', label: 'Urgent' },
                { value: 'high', label: 'High' },
                { value: 'medium', label: 'Medium' },
                { value: 'low', label: 'Low' },
              ]}
            />
            <SelectField
              label="Assignee"
              value={assigneeId}
              onChange={setAssigneeId}
              options={[
                { value: '', label: 'Unassigned' },
                ...activeUsers.map((user) => ({ value: user.id, label: user.name })),
              ]}
            />
            <TextField label="Due date" type="date" value={dueDate} onChange={setDueDate} />
          </div>
          <TextField label="Notes" value={notes} onChange={setNotes} textarea />
          <p className="text-[11px] text-muted-foreground">
            The new item gets a direct link to this product and can also join a feature later.
          </p>
          <ErrorText>{error}</ErrorText>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              if (!title.trim()) {
                setError('Enter a title.');
                return;
              }
              setError(null);
              onCreated({
                title: title.trim(),
                issueType,
                priority,
                projectId,
                assigneeId,
                dueDate,
                notes: notes.trim(),
              });
            }}
          >
            Create work
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
