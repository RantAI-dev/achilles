import React, { useMemo, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import type { TaskIssueType, TaskPriority } from '../../../../types/achilles';
import { productWorkRows } from '../model/membership';
import { featureById } from '../model/catalog';
import { useProductWorkStore } from '../store';
import {
  Badge,
  CheckField,
  DialogFooter,
  EmptyState,
  ErrorText,
  ISSUE_TYPE_LABEL,
  SelectField,
  TASK_STATUS_LABEL,
  TASK_STATUS_TONE,
  TextField,
  formatDate,
} from '../ui/shared';
import type { TabBase } from '../ui/types';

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
          getUser(row.task.assigneeId).name,
        ]
          .join(' ')
          .toLowerCase()
          .includes(normalized);
      }),
    [rows, showArchived, statusFilter, normalized, projectMap, getUser]
  );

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

      <div className="flex min-w-0 flex-wrap items-end gap-2 rounded-lg border border-border bg-card p-3">
        <div className="min-w-[180px] flex-1 space-y-1">
          <label htmlFor="all-work-search" className="block text-xs font-medium text-fg-2">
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
        <div className="pb-2">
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
              ? 'Create work in this product or link work to a feature. Direct, feature and project reasons appear separately.'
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
        <div className="min-w-0 divide-y divide-border rounded-lg border border-border bg-card">
          {filtered.map((row) => {
            const task = row.task;
            const project = task.projectId ? projectMap.get(task.projectId) : undefined;
            const hiddenProject =
              row.reasons.projectIds.length > 0 &&
              row.reasons.projectIds.some((id) => !projectMap.has(id));
            const visibleProjectNames = row.reasons.projectIds
              .filter((id) => projectMap.has(id))
              .map((id) => projectMap.get(id)!.name);
            return (
              <div key={task.id} className="min-w-0 px-3 py-3">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="w-16 shrink-0 text-[11px] tabular-nums text-muted-foreground">
                    {task.key ?? '—'}
                  </span>
                  <button
                    type="button"
                    onClick={() => open({ kind: 'item', id: task.id })}
                    className="min-w-0 flex-1 basis-48 truncate text-left text-[13px] font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    {task.title}
                  </button>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <Badge tone="gray">{ISSUE_TYPE_LABEL[task.issueType ?? 'task']}</Badge>
                    <Badge tone={TASK_STATUS_TONE[task.status]}>
                      {TASK_STATUS_LABEL[task.status]}
                    </Badge>
                  </div>
                </div>
                <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pl-0 text-[11px] text-muted-foreground sm:pl-[72px]">
                  <span>{project ? project.name : 'No project'}</span>
                  <span>{getUser(task.assigneeId).name}</span>
                  <span>Due {formatDate(task.dueDate)}</span>
                  {row.archived && <Badge tone="gray">Archived project</Badge>}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 sm:pl-[72px]">
                  {row.reasons.direct && <Badge tone="blue">Direct</Badge>}
                  {row.reasons.featureIds.map((id) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => onOpenFeature(id)}
                      className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <Badge tone="purple">{`Feature · ${featureById(workspace, id)?.name ?? 'Feature'}`}</Badge>
                    </button>
                  ))}
                  {visibleProjectNames.map((name) => (
                    <Badge key={name} tone="green">{`Project · ${name}`}</Badge>
                  ))}
                  {hiddenProject && <Badge tone="gray">Project</Badge>}
                </div>
              </div>
            );
          })}
        </div>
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
              assigneeId: input.assigneeId,
              dueDate: input.dueDate || undefined,
              status: 'todo',
              notes: input.notes,
              sourceType: 'personal',
              sourceLabel: `Product · ${productName}`,
              sourceModule: 'tasks',
              sourceEntityId: productKey,
            });
            useProductWorkStore.getState().linkItemDirect(viewerId, productKey, id);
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
              options={activeUsers.map((user) => ({ value: user.id, label: user.name }))}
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
