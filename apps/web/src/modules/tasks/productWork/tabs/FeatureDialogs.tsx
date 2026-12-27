import React, { useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { Checkbox } from '../../../../components/ui/checkbox';
import type { TaskItem, TaskProject } from '../../../../types/achilles';
import type { Feature, ProductKey } from '../model/types';
import { itemLinksAcrossProducts } from '../model/membership';
import { useProductWorkStore } from '../store';
import {
  DialogFooter,
  ErrorText,
  ISSUE_TYPE_LABEL,
  SelectField,
  TextField,
} from '../ui/shared';
import type { TabBase } from '../ui/types';
import { WorkStatusBadge } from '../../registryWork/Visuals';

export const TaskRow: React.FC<{
  task: TaskItem;
  project?: TaskProject;
  getUser: TabBase['getUser'];
  onOpen: () => void;
}> = ({ task, project, getUser, onOpen }) => (
  <button
    type="button"
    onClick={onOpen}
    className="flex min-w-0 w-full items-center gap-2 rounded-md px-1 py-1.5 text-left outline-none hover:bg-hover/70 focus-visible:ring-2 focus-visible:ring-ring/40"
  >
    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
      {task.key ?? task.id.slice(0, 6)}
    </span>
    <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{task.title}</span>
    <span className="hidden shrink-0 text-[11px] text-muted-foreground sm:inline">
      {ISSUE_TYPE_LABEL[task.issueType ?? 'task']}
    </span>
    <WorkStatusBadge item={task} />
    {project && <span className="hidden max-w-24 truncate text-[11px] text-muted-foreground md:inline">{project.name}</span>}
    <span className="hidden max-w-24 truncate text-[11px] text-muted-foreground lg:inline">
      {task.assigneeId ? getUser(task.assigneeId).name : 'Unassigned'}
    </span>
  </button>
);

export const LinkWorkDialog: React.FC<TabBase & {
  dialogOpen: boolean;
  onClose: () => void;
  feature: Feature;
  onOpenItem: (id: string) => void;
}> = ({ dialogOpen, onClose, feature, workspace, viewerId, teams, items, projects, workspaces, getUser }) => {
  const allKeys = teams.contexts
    .filter((context): context is { key: ProductKey; name: string; canManage: boolean; archived: boolean } =>
      context.key.startsWith('product:')
    )
    .map((context) => context.key);
  const projectMap = new Map(projects.map((project) => [project.id, project]));
  const visibleItems = items.filter((item) => {
    if (item.issueType === 'epic') return false;
    const project = item.projectId ? projectMap.get(item.projectId) : undefined;
    return !project || project.status !== 'archived';
  });
  const [selected, setSelected] = useState<string[]>(() =>
    visibleItems
      .filter((item) => (workspace.featureLinks[item.id] ?? []).includes(feature.id))
      .map((item) => item.id)
  );
  const save = () => {
    const store = useProductWorkStore.getState();
    for (const item of visibleItems) {
      const links = itemLinksAcrossProducts(workspaces, viewerId, allKeys, item.id);
      const currently = links.featureIds.includes(feature.id);
      const should = selected.includes(item.id);
      if (currently === should) continue;
      const nextFeatures = should
        ? [...links.featureIds, feature.id]
        : links.featureIds.filter((id) => id !== feature.id);
      store.setItemLinks(viewerId, allKeys, item.id, links.directKeys, nextFeatures);
    }
    onClose();
  };
  return (
    <Dialog open={dialogOpen} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title={`Link existing work · ${feature.name}`} className="max-w-xl">
        <div className="max-h-[65vh] space-y-1 overflow-y-auto px-5 py-4">
          {visibleItems.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No visible work items to link.</p>
          ) : (
            visibleItems.map((item) => {
              const checked = selected.includes(item.id);
              return (
                <div key={item.id} className="flex items-start gap-2 rounded-md border border-border px-3 py-2 text-[13px] hover:bg-hover/60">
                  <Checkbox
                    id={`link-work-${item.id}`}
                    aria-label={`Link ${item.title}`}
                    checked={checked}
                    onCheckedChange={(next) =>
                      setSelected((current) =>
                        next ? [...current, item.id] : current.filter((id) => id !== item.id)
                      )
                    }
                    className="mt-0.5"
                  />
                  <label htmlFor={`link-work-${item.id}`} className="min-w-0 flex-1 cursor-pointer">
                    <span className="block truncate font-medium text-foreground">
                      {item.key ? `${item.key} · ` : ''}
                      {item.title}
                    </span>
                    <span className="block truncate text-[11px] text-muted-foreground">
                      {item.projectId && projectMap.get(item.projectId)?.name
                        ? projectMap.get(item.projectId)!.name
                        : 'No project'}{' '}
                      · {item.assigneeId ? getUser(item.assigneeId).name : 'Unassigned'}
                    </span>
                  </label>
                </div>
              );
            })
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" onClick={save}>
            Save links
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export const DocDialog: React.FC<{
  dialogOpen: boolean;
  onClose: () => void;
  onSave: (input: { title: string; reference: string; revision?: string }) => string | null;
}> = ({ dialogOpen, onClose, onSave }) => {
  const [title, setTitle] = useState('');
  const [reference, setReference] = useState('');
  const [revision, setRevision] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open={dialogOpen} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title="Add specification" className="max-w-lg">
        <div className="space-y-3 px-5 py-4">
          <TextField label="Title" value={title} onChange={setTitle} />
          <TextField label="Reference or summary" value={reference} onChange={setReference} textarea />
          <TextField label="Revision (optional)" value={revision} onChange={setRevision} />
          <ErrorText>{error}</ErrorText>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              const message = onSave({ title, reference, revision: revision || undefined });
              if (message) setError(message);
              else onClose();
            }}
          >
            Add specification
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export const DecisionDialog: React.FC<{
  dialogOpen: boolean;
  onClose: () => void;
  decisions: Feature['decisions'];
  onSave: (input: { title: string; reason: string; supersedesId?: string }) => string | null;
}> = ({ dialogOpen, onClose, decisions, onSave }) => {
  const [title, setTitle] = useState('');
  const [reason, setReason] = useState('');
  const [supersedesId, setSupersedesId] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open={dialogOpen} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title="Record decision" className="max-w-lg">
        <div className="space-y-3 px-5 py-4">
          <TextField label="Title" value={title} onChange={setTitle} />
          <TextField label="Reason and trade-offs" value={reason} onChange={setReason} textarea />
          <SelectField
            label="Supersedes (optional)"
            value={supersedesId}
            onChange={setSupersedesId}
            options={[
              { value: '', label: 'New decision' },
              ...decisions.map((decision) => ({ value: decision.id, label: decision.title })),
            ]}
          />
          <ErrorText>{error}</ErrorText>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              const message = onSave({ title, reason, supersedesId: supersedesId || undefined });
              if (message) setError(message);
              else onClose();
            }}
          >
            Save decision
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
