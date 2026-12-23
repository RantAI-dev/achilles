import React, { useState } from 'react';
import { ArrowUpRight, FolderKanban, Pencil, Rocket } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import type { TabBase } from '../ui/types';
import { linkedProjectIds, productWorkRows } from '../model/membership';
import { formatDate, Card, DialogFooter, EmptyState, KeyValue, PersonLabel, StageBadge, TextField } from '../ui/shared';
import { useProductWorkStore } from '../store';

export const OverviewTab: React.FC<TabBase & { onOpenTab: (tab: string) => void }> = (props) => {
  const {
    productKey,
    productName,
    workspace,
    canManage,
    teams,
    items,
    projects,
    getUser,
    open,
    onOpenTab,
    archived,
  } = props;
  const [editing, setEditing] = useState(false);
  const meta = workspace.meta;
  const linked = linkedProjectIds(teams, productKey)
    .map((id) => projects.find((project) => project.id === id))
    .filter((project): project is NonNullable<typeof project> => !!project);
  const rows = productWorkRows(workspace, teams, productKey, items, projects);
  const projectMap = new Map(projects.map((project) => [project.id, project]));
  const openWork = rows.filter(
    (row) =>
      row.task.issueType !== 'epic' &&
      row.task.status !== 'done' &&
      row.task.status !== 'declined' &&
      !row.archived &&
      !(row.task.projectId && projectMap.get(row.task.projectId)?.status === 'archived')
  );
  const planned = workspace.releases
    .filter((release) => release.status === 'Planned')
    .sort((a, b) => a.plannedDate.localeCompare(b.plannedDate));
  const activeFeatures = workspace.features.filter((feature) => feature.stage !== 'Retired');

  return (
    <div className="grid min-w-0 gap-x-8 gap-y-5 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
      <div className="min-w-0 space-y-4">
        <Card
          title="Product strategy"
          aside={
            canManage && !archived ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setEditing(true)}
              >
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                Edit strategy
              </Button>
            ) : undefined
          }
        >
          <div className="space-y-3">
            <div>
              <h3 className="text-lg font-semibold tracking-[-0.02em] text-foreground">
                {meta.vision || `${productName} strategy not set`}
              </h3>
              <p className="mt-1 text-[13px] text-muted-foreground">
                {meta.audience || 'Add the audience this product serves.'}
              </p>
            </div>
            <dl>
              <KeyValue label="Objective">{meta.goal || '—'}</KeyValue>
              <KeyValue label="Initiative">{meta.initiative || '—'}</KeyValue>
              <KeyValue label="Key result">
                {meta.metricName
                  ? `${meta.metricName} · ${meta.base} → ${meta.target} ${meta.unit}`
                  : '—'}
              </KeyValue>
              <KeyValue label="Review by">{formatDate(meta.reviewDate)}</KeyValue>
            </dl>
          </div>
        </Card>

        <Card
          title="Delivery"
          aside={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => onOpenTab('projects')}
            >
              All projects
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          }
        >
          {linked.length === 0 ? (
            <EmptyState
              title="No linked projects yet"
              description="Link an existing project in Projects to include its work in this product."
              action={
                <Button type="button" size="sm" variant="outline" onClick={() => onOpenTab('projects')}>
                  Open Projects
                </Button>
              }
            />
          ) : (
            <ul className="space-y-1">
              {linked
                .filter((project) => project.status !== 'archived')
                .map((project) => {
                  const lead = getUser(project.leadId);
                  return (
                    <li key={project.id}>
                      <button
                        type="button"
                        onClick={() => open({ kind: 'project', id: project.id, tab: 'overview' })}
                        className="flex min-w-0 w-full items-center gap-2 rounded-md px-2 py-2 text-left outline-none transition-colors hover:bg-hover/70 focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <FolderKanban className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium text-foreground">
                            {project.name}
                          </span>
                          <span className="block truncate text-[11px] text-muted-foreground">
                            {project.key} · {lead.name}
                          </span>
                        </span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
            </ul>
          )}
        </Card>
      </div>

      <div className="min-w-0 space-y-4 lg:border-l lg:border-border lg:pl-8">
        <Card title="Ownership">
          <dl>
            <KeyValue label="Product owner">
              <PersonLabel user={getUser(meta.ownerId)} />
            </KeyValue>
            <KeyValue label="Areas">{workspace.areas.length}</KeyValue>
            <KeyValue label="Features">{activeFeatures.length}</KeyValue>
            <KeyValue label="Open work">
              <button
                type="button"
                onClick={() => onOpenTab('all-work')}
                className="inline-flex items-center gap-1 rounded-sm text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                {openWork.length}
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </KeyValue>
          </dl>
        </Card>

        <Card
          title="Upcoming releases"
          aside={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => onOpenTab('releases')}
            >
              Releases
            </Button>
          }
        >
          {planned.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No planned releases.</p>
          ) : (
            <ul className="space-y-2">
              {planned.map((release) => (
                <li key={release.id}>
                  <button
                    type="button"
                    onClick={() => onOpenTab('releases')}
                    className="flex min-w-0 w-full items-start gap-2 rounded-md p-2 text-left outline-none hover:bg-hover/70 focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <Rocket className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-foreground">
                        {release.name}
                      </span>
                      <span className="block text-[11px] text-muted-foreground">
                        {formatDate(release.plannedDate)} · {release.itemIds.length} work items
                      </span>
                    </span>
                    <StageBadge stage="Planned" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>

        {workspace.features.some((feature) => feature.decisions.length) && (
          <Card title="Recent decisions">
            <ul className="space-y-2">
              {workspace.features
                .filter((feature) => feature.decisions.length)
                .slice(0, 3)
                .map((feature) => (
                  <li key={feature.id} className="min-w-0 text-[13px]">
                    <button
                      type="button"
                      onClick={() => props.onOpenTab(`feature:${feature.id}`)}
                      className="text-left font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      {feature.decisions[0].title}
                    </button>
                    <p className="truncate text-[11px] text-muted-foreground">
                      {feature.name} · {formatDate(feature.decisions[0].at)}
                    </p>
                  </li>
                ))}
            </ul>
          </Card>
        )}
      </div>

      {editing && (
        <StrategyDialog
          open={editing}
          onClose={() => setEditing(false)}
          initial={meta}
          users={props.users}
          onSave={(patch) =>
            useProductWorkStore.getState().saveProductMeta(props.viewerId, productKey, patch)
          }
        />
      )}
    </div>
  );
};

const StrategyDialog: React.FC<{
  open: boolean;
  onClose: () => void;
  initial: TabBase['workspace']['meta'];
  users: TabBase['users'];
  onSave: (patch: Partial<TabBase['workspace']['meta']>) => void;
}> = ({ open, onClose, initial, users, onSave }) => {
  const [form, setForm] = useState(initial);
  const set = (key: keyof typeof form, value: string | number) =>
    setForm((current) => ({ ...current, [key]: value }));
  const ownerOptions = users
    .filter((user) => user.orgRole !== 'guest')
    .map((user) => ({ value: user.id, label: user.name }));
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title="Product and strategy" className="max-w-2xl">
        <div className="max-h-[70vh] space-y-4 overflow-y-auto px-5 py-4">
          <TextField label="Vision" value={form.vision} onChange={(v) => set('vision', v)} textarea />
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <TextField label="Audience" value={form.audience} onChange={(v) => set('audience', v)} />
            <div className="min-w-0 space-y-1">
              <label htmlFor="strategy-owner" className="block text-xs font-medium text-fg-2">
                Owner
              </label>
              <select
                id="strategy-owner"
                value={form.ownerId}
                onChange={(event) => set('ownerId', event.target.value)}
                className="h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
              >
                {ownerOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <TextField label="Objective" value={form.goal} onChange={(v) => set('goal', v)} />
            <TextField label="Initiative" value={form.initiative} onChange={(v) => set('initiative', v)} />
            <TextField label="Key result" value={form.metricName} onChange={(v) => set('metricName', v)} />
            <div className="grid min-w-0 grid-cols-3 gap-2">
              <TextField
                label="Baseline"
                type="number"
                value={String(form.base)}
                onChange={(v) => set('base', Number(v))}
              />
              <TextField
                label="Target"
                type="number"
                value={String(form.target)}
                onChange={(v) => set('target', Number(v))}
              />
              <TextField label="Unit" value={form.unit} onChange={(v) => set('unit', v)} />
            </div>
            <TextField
              label="Review date"
              type="date"
              value={form.reviewDate}
              onChange={(v) => set('reviewDate', v)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              onSave({
                ...form,
                base: Number(form.base),
                target: Number(form.target),
              });
              onClose();
            }}
          >
            Save product
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
