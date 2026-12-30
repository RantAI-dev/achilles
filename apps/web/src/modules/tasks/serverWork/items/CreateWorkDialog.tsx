import React, { useEffect, useMemo, useRef, useState } from 'react';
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
import { inputClass, labelClass } from '../../registryWork/formStyles';
import { CreateOptionalDetails } from '../../CreateOptionalDetails';
import { CreateWorkAttachmentsField } from '../../attachments/CreateWorkAttachmentsField';
import {
  resolveCreateAttachmentPlan,
  type DraftAttachment,
} from '../../attachments/draftAttachments';
import { resolveWorkRecipients, type WorkPerson } from '../../attachments/workPeople';
import { MAX_DESCRIPTION_LENGTH } from '../../workDetail/WorkDescriptionField';
import { MAX_CREATE_IMAGES } from '../../workDetail/workImages';
import { isContentEditableElement } from '../../workDetail/editableFocus';
import { DescriptionCharNotice, WorkMarkdownEditor } from '../../workDetail/WorkMarkdownEditor';
import { useServerCreateAttachments } from '../resources/useServerCreateAttachments';
import { MissingTeamOption } from './MissingTeamOption';
import { useWorkApi, useIdempotencyKey } from './api';
import { BUILTIN_TYPE_KEYS, typeLabel } from './labels';
import type { PersonOption } from './people';
import type { CreateDefaults, WorkListContext } from './types';
import type { CustomFieldsDraft } from './customFields';
import {
  buildCreateWorkBody,
  initialCreateDraft,
  parentOptions,
  type CreateWorkDraft,
} from './createWorkRules';
import { useServerCreateImages } from './useServerWorkImages';
import { WorkCustomFields } from './WorkCustomFields';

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
  onOpenWork?: (id: string) => void;
  onCreated: (detail: WorkItemDetail) => void;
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
  onOpenWork,
  onCreated,
}) => {
  const api = useWorkApi();
  const app = useAchilles();
  const keys = useIdempotencyKey();
  const createImages = useServerCreateImages();
  const createAttachments = useServerCreateAttachments();
  const [draft, setDraft] = useState<CreateWorkDraft>(() =>
    initialCreateDraft(context, defaults, app.currentUser.id),
  );
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [shareUploads, setShareUploads] = useState(true);
  const [descriptionUploading, setDescriptionUploading] = useState(false);
  const [editorSession, setEditorSession] = useState(0);
  const [error, setError] = useState('');
  const createdRef = useRef(false);
  const wasOpenRef = useRef(open);

  const createMutation = useMutation({
    mutationFn: ({ body, key }: { body: NewWorkItem; key: string }) =>
      api.items.createWorkItem(body, { idempotencyKey: key }),
  });

  useEffect(() => {
    const prevOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (prevOpen && !open) {
      if (!createdRef.current) createImages.cancelAll();
      setAttachments([]);
      setShareUploads(true);
      createdRef.current = false;
      return;
    }
    if (!open) return;
    createdRef.current = false;
    setDraft(initialCreateDraft(context, defaults, app.currentUser.id));
    setAttachments([]);
    setShareUploads(true);
    setDescriptionUploading(false);
    setEditorSession((n) => n + 1);
    setError('');
    keys.reset();
    // Reset only when the dialog opens; the caller keeps defaults stable for that open.
  }, [open]); // Reset only when the dialog opens.

  const set = <K extends keyof CreateWorkDraft>(field: K, value: CreateWorkDraft[K]) => {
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

  const workPeople = useMemo<WorkPerson[]>(
    () =>
      people.length > 0
        ? people.map((person) => ({ id: person.id, name: person.name, email: person.email }))
        : app.users.map((user) => ({ id: user.id, name: user.name, email: user.email })),
    [people, app.users],
  );
  const draftRecipients = useMemo(
    () =>
      resolveWorkRecipients(
        { assigneeId: draft.assigneeId || null },
        workPeople,
        [app.currentUser.id],
      ),
    [draft.assigneeId, workPeople, app.currentUser.id],
  );

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (createMutation.isPending) return;
    if (descriptionUploading) {
      setError('Wait for image uploads to finish before creating.');
      return;
    }
    const usedBlobIds = createImages.blobIdsIn(draft.description);
    const built = buildCreateWorkBody(draft, usedBlobIds);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    const stagedPlan = resolveCreateAttachmentPlan(
      attachments,
      shareUploads,
      draftRecipients,
    );
    setError('');
    try {
      const key = keys.keyFor(built.body);
      const created = await createMutation.mutateAsync({ body: built.body, key });
      keys.reset();
      createImages.onCreateSuccess(usedBlobIds);
      createdRef.current = true;
      setAttachments([]);
      setShareUploads(true);
      await api.putDetail(created);
      await api.invalidate();
      if (stagedPlan.length > 0) {
        createAttachments.attachToCreatedWork(created, stagedPlan, people, onOpenWork);
      }
      onOpenChange(false);
      onCreated(created);
    } catch (caught) {
      setError(formatMutationError(caught));
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next, details) => {
        if (!next && details?.reason === 'escape-key' && isContentEditableElement(document.activeElement)) {
          return;
        }
        onOpenChange(next);
      }}
    >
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
                  <option value="">Unassigned</option>
                  {draft.assigneeId !== '' && !assigneeInList && (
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
            <div className={labelClass}>
              <span>Description</span>
              {open && (
                <WorkMarkdownEditor
                  key={`create-work-${editorSession}`}
                  value={draft.description}
                  onChange={(value) => set('description', value)}
                  ariaLabel="Description"
                  placeholder="Add a description…"
                  disabled={createMutation.isPending}
                  images={createImages.images}
                  maxLength={MAX_DESCRIPTION_LENGTH}
                  minRows={4}
                  onBusyChange={setDescriptionUploading}
                />
              )}
              <DescriptionCharNotice length={draft.description.length} maxLength={MAX_DESCRIPTION_LENGTH} />
              {createImages.blobIdsIn(draft.description).length > MAX_CREATE_IMAGES && (
                <span role="alert" className="text-[11px] font-normal text-destructive">
                  Use at most {MAX_CREATE_IMAGES} images.
                </span>
              )}
              {descriptionUploading && (
                <span role="status" className="text-[11px] font-normal text-fg-2">
                  Uploading image… Creating is available once uploads finish.
                </span>
              )}
            </div>
            {createAttachments.canAttach && (
              <CreateWorkAttachmentsField
                attachments={attachments}
                onAttachmentsChange={setAttachments}
                shareUploads={shareUploads}
                onShareUploadsChange={setShareUploads}
                recipients={draftRecipients}
                currentUserId={app.currentUser.id}
                isGuest={createAttachments.isGuest}
                itemLabel={draft.title.trim() || 'new work'}
                disabled={createMutation.isPending}
              />
            )}
            <CreateOptionalDetails
              open={open}
              acceptance={draft.acceptance}
              onAcceptanceChange={(value) => set('acceptance', value)}
              checklist={draft.checklist}
              onChecklistChange={(rows) => set('checklist', rows)}
              disabled={createMutation.isPending}
            />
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
            <Button
              type="submit"
              disabled={
                createMutation.isPending ||
                descriptionUploading ||
                draft.description.length > MAX_DESCRIPTION_LENGTH
              }
              className="max-md:h-11"
            >
              {createMutation.isPending ? 'Creating…' : 'Create work'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
