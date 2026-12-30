import React, { useEffect, useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Button } from '../../../../components/ui/button';
import { Checkbox } from '../../../../components/ui/checkbox';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { LoadMoreFooter } from '../../../../components/ui/LoadMoreFooter';
import { formatMutationError } from '../../../../api/errors';
import type {
  NewWorkItem,
  WorkItemDetail,
  WorkItemSummary,
} from '../../../../api/clients/work/items';
import type { WorkProduct, WorkProject } from '../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../api/clients/teams';
import { useAchilles } from '../../../../store/AchillesContext';
import { inputClass, labelClass, textareaClass } from '../../registryWork/formStyles';
import { MissingTeamOption } from './MissingTeamOption';
import { useWorkApi, useIdempotencyKey } from './api';
import { BUILTIN_TYPE_KEYS, typeLabel } from './labels';
import type { PersonOption } from './people';
import type { CreateDefaults, WorkListContext } from './types';
import {
  emptyCustomFieldsDraft,
  validateCustomFields,
  type CustomFieldsDraft,
} from './customFields';
import { WorkCustomFields } from './WorkCustomFields';

interface Draft {
  title: string;
  typeKey: string;
  projectId: string;
  parentId: string;
  teamId: string;
  assigneeId: string;
  priority: string;
  startOn: string;
  dueOn: string;
  publishOn: string;
  description: string;
  acceptance: string;
  labels: string;
  checklist: string;
  productIds: string[];
  custom: CustomFieldsDraft;
}

export interface CreateWorkDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  context: WorkListContext;
  defaults?: CreateDefaults;
  projects: readonly WorkProject[];
  products: readonly WorkProduct[];
  teams: readonly TeamResponse[];
  people: readonly PersonOption[];
  items: readonly WorkItemSummary[];
  hasMoreProjects: boolean;
  loadingMoreProjects: boolean;
  projectsLoadMoreError?: unknown;
  onLoadMoreProjects: () => void;
  hasMoreProducts: boolean;
  loadingMoreProducts: boolean;
  productsLoadMoreError?: unknown;
  onLoadMoreProducts: () => void;
  onCreated: (detail: WorkItemDetail) => void;
}

function initialDraft(
  context: WorkListContext,
  defaults: CreateDefaults | undefined,
  currentUserId: string,
): Draft {
  return {
    title: '',
    typeKey: defaults?.typeKey ?? 'task',
    projectId: defaults?.projectId !== undefined ? defaults.projectId : context.projectId ?? '',
    parentId: defaults?.parentId ?? '',
    teamId: defaults?.teamId !== undefined ? defaults.teamId : context.teamId ?? '',
    assigneeId: defaults?.assigneeId ?? currentUserId,
    priority: 'medium',
    startOn: '',
    dueOn: defaults?.dueOn ?? '',
    publishOn: '',
    description: '',
    acceptance: '',
    labels: '',
    checklist: '',
    productIds:
      defaults?.productIds !== undefined
        ? [...new Set(defaults.productIds)]
        : context.productId
          ? [context.productId]
          : [],
    custom: emptyCustomFieldsDraft(),
  };
}

function parentOptions(items: readonly WorkItemSummary[], draft: Draft): WorkItemSummary[] {
  if (draft.typeKey === 'epic') return [];
  const byId = new Map(items.map((item) => [item.id, item]));
  const depthOf = (id: string): number => {
    let depth = 0;
    let current = byId.get(id)?.parentId ?? null;
    const seen = new Set<string>([id]);
    while (current && !seen.has(current) && depth < 10) {
      seen.add(current);
      depth += 1;
      current = byId.get(current)?.parentId ?? null;
    }
    return depth;
  };
  return items.filter((candidate) => {
    if ((candidate.projectId ?? '') !== draft.projectId) return false;
    if (candidate.typeKey === 'approval') return false;
    if (depthOf(candidate.id) >= 2) return false;
    if (
      (candidate.category === 'done' || candidate.category === 'declined') &&
      candidate.typeKey !== 'epic'
    ) {
      return false;
    }
    return true;
  });
}

export const CreateWorkDialog: React.FC<CreateWorkDialogProps> = ({
  open,
  onOpenChange,
  context,
  defaults,
  projects,
  products,
  teams,
  people,
  items,
  hasMoreProjects,
  loadingMoreProjects,
  projectsLoadMoreError,
  onLoadMoreProjects,
  hasMoreProducts,
  loadingMoreProducts,
  productsLoadMoreError,
  onLoadMoreProducts,
  onCreated,
}) => {
  const api = useWorkApi();
  const app = useAchilles();
  const keys = useIdempotencyKey();
  const [draft, setDraft] = useState<Draft>(() =>
    initialDraft(context, defaults, app.currentUser.id),
  );
  const [error, setError] = useState('');

  const createMutation = useMutation({
    mutationFn: ({ body, key }: { body: NewWorkItem; key: string }) =>
      api.items.createWorkItem(body, { idempotencyKey: key }),
  });

  useEffect(() => {
    if (!open) return;
    setDraft(initialDraft(context, defaults, app.currentUser.id));
    setError('');
    keys.reset();
    // Reset only when the dialog opens; the caller keeps defaults stable for that open.
  }, [open]); // Reset only when the dialog opens.

  const set = <K extends keyof Draft>(field: K, value: Draft[K]) => {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setError('');
  };

  const activeProjects = useMemo(
    () => projects.filter((project) => project.state !== 'archived'),
    [projects],
  );
  const activeProducts = useMemo(
    () => products.filter((product) => !product.isArchived),
    [products],
  );
  const parentList = useMemo(() => parentOptions(items, draft), [items, draft]);
  const parentInList = parentList.some((item) => item.id === draft.parentId);
  const projectInList = activeProjects.some((project) => project.id === draft.projectId);
  const teamInList = teams.some((team) => team.id === draft.teamId);
  const assigneeInList = people.some((person) => person.id === draft.assigneeId);
  const missingProducts = draft.productIds.filter(
    (id) => !activeProducts.some((product) => product.id === id),
  );

  const changeType = (typeKey: string) => {
    setDraft((previous) => ({
      ...previous,
      typeKey,
      parentId: typeKey === 'epic' ? '' : previous.parentId,
    }));
    setError('');
  };

  const changeProject = (projectId: string) => {
    setDraft((previous) => {
      const parent = previous.parentId
        ? items.find((item) => item.id === previous.parentId)
        : undefined;
      const keepParent = parent && (parent.projectId ?? '') === projectId;
      return { ...previous, projectId, parentId: keepParent ? previous.parentId : '' };
    });
    setError('');
  };

  const toggleProduct = (productId: string, checked: boolean) => {
    setDraft((previous) => ({
      ...previous,
      productIds: checked
        ? [...new Set([...previous.productIds, productId])]
        : previous.productIds.filter((id) => id !== productId),
    }));
    setError('');
  };

  const setCustomFields = (custom: CustomFieldsDraft) => {
    setDraft((previous) => ({ ...previous, custom }));
    setError('');
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (createMutation.isPending) return;
    const title = draft.title.trim();
    if (title.length < 1 || title.length > 160) {
      setError('Use a title of 1 to 160 characters.');
      return;
    }
    if (draft.typeKey === 'epic' && draft.parentId) {
      setError('An epic must stay at the top level.');
      return;
    }
    if (draft.startOn && draft.dueOn && draft.startOn > draft.dueOn) {
      setError('Start date must be on or before the due date.');
      return;
    }
    const labels = draft.labels
      .split(',')
      .map((label) => label.trim())
      .filter(Boolean);
    if (labels.length > 50) {
      setError('Use at most 50 labels.');
      return;
    }
    const checklist = draft.checklist
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (checklist.length > 100) {
      setError('Use at most 100 checklist steps.');
      return;
    }
    if (!draft.assigneeId) {
      setError('Choose an assignee.');
      return;
    }
    const customResult = validateCustomFields({}, draft.custom, draft.typeKey);
    if (!customResult.ok) {
      setError(customResult.error ?? 'Check the custom fields.');
      return;
    }
    if (draft.assigneeId) {
      const body: NewWorkItem = {
        title,
        typeKey: draft.typeKey,
        projectId: draft.projectId || null,
        parentId: draft.parentId || null,
        teamId: draft.teamId || null,
        assigneeId: draft.assigneeId,
        priority: draft.priority,
        startOn: draft.startOn || null,
        dueOn: draft.dueOn || null,
        publishOn: draft.publishOn || null,
        description: draft.description,
        acceptance: draft.acceptance,
        labels,
        checklist,
        productIds: draft.productIds,
        featureIds: [],
        fieldValues: customResult.fieldValues,
      };
      setError('');
      try {
        const key = keys.keyFor(body);
        const created = await createMutation.mutateAsync({ body, key });
        keys.reset();
        await api.putDetail(created);
        await api.invalidate();
        onOpenChange(false);
        onCreated(created);
      } catch (caught) {
        setError(formatMutationError(caught));
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="New work"
        description="Only a title is required; add context and execution details as needed."
        className="max-w-xl p-0 overflow-hidden"
      >
        <form onSubmit={submit} noValidate className="flex max-h-[84vh] flex-col">
          <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-5">
            <label className={labelClass}>
              <span>Title</span>
              <input
                autoFocus
                required
                value={draft.title}
                onChange={(event) => set('title', event.target.value.replace(/\n/g, ' '))}
                placeholder="What needs to be done?"
                className={inputClass}
              />
            </label>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className={labelClass}>
                <span>Type</span>
                <select
                  value={draft.typeKey}
                  onChange={(event) => changeType(event.target.value)}
                  className={inputClass}
                >
                  {BUILTIN_TYPE_KEYS.map((key) => (
                    <option key={key} value={key}>
                      {typeLabel(key)}
                    </option>
                  ))}
                </select>
              </label>
              <div className="space-y-1">
                <label className={labelClass}>
                  <span>Project</span>
                  <select
                    value={draft.projectId}
                    onChange={(event) => changeProject(event.target.value)}
                    className={inputClass}
                  >
                    <option value="">No project</option>
                    {draft.projectId && !projectInList && (
                      <option value={draft.projectId}>Current project</option>
                    )}
                    {activeProjects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                </label>
                <LoadMoreFooter
                  hasNextPage={hasMoreProjects}
                  loadingMore={loadingMoreProjects}
                  error={projectsLoadMoreError}
                  errorMessage={projectsLoadMoreError ? formatMutationError(projectsLoadMoreError) : undefined}
                  loadMoreLabel="Load more projects"
                  loadingLabel="Loading projects…"
                  onLoadMore={onLoadMoreProjects}
                  className="pt-0"
                />
              </div>
              <label className={labelClass}>
                <span>Parent</span>
                <select
                  value={draft.parentId}
                  disabled={draft.typeKey === 'epic'}
                  onChange={(event) => set('parentId', event.target.value)}
                  className={inputClass}
                >
                  <option value="">No parent</option>
                  {draft.parentId && !parentInList && (
                    <option value={draft.parentId}>
                      {defaults?.parentLabel ?? 'Selected parent'}
                    </option>
                  )}
                  {parentList.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.key} · {option.title}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Assignee</span>
                <select
                  value={draft.assigneeId}
                  onChange={(event) => set('assigneeId', event.target.value)}
                  className={inputClass}
                >
                  {!assigneeInList && (
                    <option value={draft.assigneeId}>
                      {draft.assigneeId === app.currentUser.id ? app.currentUser.name : 'Selected person'}
                    </option>
                  )}
                  {people.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Team</span>
                <select
                  value={draft.teamId}
                  onChange={(event) => set('teamId', event.target.value)}
                  className={inputClass}
                >
                  <option value="">No team</option>
                  {draft.teamId && !teamInList && (
                    <MissingTeamOption teamId={draft.teamId} />
                  )}
                  {teams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Priority</span>
                <select
                  value={draft.priority}
                  onChange={(event) => set('priority', event.target.value)}
                  className={inputClass}
                >
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                  <option value="urgent">Urgent</option>
                </select>
              </label>
              <label className={labelClass}>
                <span>Start date</span>
                <input
                  type="date"
                  value={draft.startOn}
                  onChange={(event) => set('startOn', event.target.value)}
                  className={inputClass}
                />
              </label>
              <label className={labelClass}>
                <span>Due date</span>
                <input
                  type="date"
                  value={draft.dueOn}
                  onChange={(event) => set('dueOn', event.target.value)}
                  className={inputClass}
                />
              </label>
              <label className={labelClass}>
                <span>Publish date</span>
                <input
                  type="date"
                  value={draft.publishOn}
                  onChange={(event) => set('publishOn', event.target.value)}
                  className={inputClass}
                />
              </label>
              <label className={labelClass}>
                <span>Labels</span>
                <input
                  value={draft.labels}
                  onChange={(event) => set('labels', event.target.value)}
                  placeholder="Comma separated"
                  className={inputClass}
                />
              </label>
            </div>
            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-muted-foreground">Products</legend>
              <p className="text-[11px] text-fg-3">The products this work belongs to.</p>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {activeProducts.map((product) => (
                  <label
                    key={product.id}
                    className="flex min-h-9 items-center gap-2 text-[13px] text-foreground max-md:min-h-11"
                  >
                    <Checkbox
                      checked={draft.productIds.includes(product.id)}
                      onCheckedChange={(checked) => toggleProduct(product.id, checked)}
                      aria-label={product.name}
                    />
                    <span>{product.name}</span>
                  </label>
                ))}
                {missingProducts.map((id) => (
                  <label
                    key={id}
                    className="flex min-h-9 items-center gap-2 text-[13px] text-foreground max-md:min-h-11"
                  >
                    <Checkbox
                      checked
                      onCheckedChange={(checked) => toggleProduct(id, checked)}
                      aria-label="Selected product"
                    />
                    <span>Selected product</span>
                  </label>
                ))}
              </div>
              <LoadMoreFooter
                hasNextPage={hasMoreProducts}
                loadingMore={loadingMoreProducts}
                error={productsLoadMoreError}
                errorMessage={productsLoadMoreError ? formatMutationError(productsLoadMoreError) : undefined}
                loadMoreLabel="Load more products"
                loadingLabel="Loading products…"
                onLoadMore={onLoadMoreProducts}
                className="pt-0"
              />
            </fieldset>
            <WorkCustomFields
              typeKey={draft.typeKey}
              draft={draft.custom}
              baseFieldValues={{}}
              disabled={createMutation.isPending}
              showLegend
              onChange={setCustomFields}
            />
            <label className={labelClass}>
              <span>Description</span>
              <textarea
                value={draft.description}
                onChange={(event) => set('description', event.target.value)}
                placeholder="Add a description…"
                rows={3}
                className={textareaClass}
              />
            </label>
            <label className={labelClass}>
              <span>Acceptance criteria</span>
              <textarea
                value={draft.acceptance}
                onChange={(event) => set('acceptance', event.target.value)}
                placeholder="What must be true before completion?"
                rows={2}
                className={textareaClass}
              />
            </label>
            <label className={labelClass}>
              <span>Checklist</span>
              <textarea
                value={draft.checklist}
                onChange={(event) => set('checklist', event.target.value)}
                placeholder="One step per line"
                rows={2}
                className={textareaClass}
              />
            </label>
            {error && (
              <p
                role="alert"
                className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
              >
                {error}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={createMutation.isPending}
              className="max-md:h-11"
            >
              Cancel
            </Button>
            <Button type="submit" disabled={createMutation.isPending} className="max-md:h-11">
              {createMutation.isPending ? 'Creating…' : 'Create work'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
