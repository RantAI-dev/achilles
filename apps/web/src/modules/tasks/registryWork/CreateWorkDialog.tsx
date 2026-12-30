import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { isTeamMember } from '../../../lib/permissions';
import { nextWorkKey } from '../../../lib/workHierarchy';
import { useAchilles } from '../../../store/AchillesContext';
import { createUniqueId } from '../../../store/helpers';
import type { TaskPriority, TaskStatus } from '../../../types/achilles';
import {
  validateAcceptance,
  validateChecklistRows,
  type ChecklistRow,
} from '../ChecklistEditor';
import { CreateOptionalDetails } from '../CreateOptionalDetails';
import { CreateWorkAttachmentsField } from '../attachments/CreateWorkAttachmentsField';
import {
  resolveCreateAttachmentPlan,
  type DraftAttachment,
} from '../attachments/draftAttachments';
import { resolveWorkRecipients, type WorkPerson } from '../attachments/workPeople';
import { useDemoCreateAttachments } from '../connectedWork/useDemoCreateAttachments';
import { useGuestCollaboratorIds } from '../../chat/useGuestCollaboratorIds';
import { canCreateInProjects } from '../connectedWork/itemRules';
import { visibleWorkItems } from '../workShell/workVisibility';
import { MAX_DESCRIPTION_LENGTH } from '../workDetail/WorkDescriptionField';
import { extractBlobIdsFromMarkdown, MAX_CREATE_IMAGES } from '../workDetail/workImages';
import { isContentEditableElement } from '../workDetail/editableFocus';
import { DescriptionCharNotice, WorkMarkdownEditor } from '../workDetail/WorkMarkdownEditor';
import type { WorkSurface } from '../workSurface';
import { blankDraft, type CreateWorkDefaults } from './blankDraft';
import { inputClass, labelClass } from './formStyles';
import type { CreateDraft } from './types';
import { useDemoWorkNotifier } from './demoWorkNotify';
import { useDemoWorkImages } from './useDemoWorkImages';
import { useWorkPrefs } from './useWorkPrefs';
import { customFieldValue, isBug, isContent, isProposal, typeOptions, typeInfo } from './workflow';
import { parentCandidates, validateCreateDraft, draftToTempTask } from './workRules';

export type { CreateWorkDefaults } from './blankDraft';

export interface CreateWorkDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  surface: WorkSurface;
  defaults?: CreateWorkDefaults;
  onCreated?: (id: string) => void;
}

const PRIORITIES: TaskPriority[] = ['low', 'medium', 'high', 'urgent'];
const STATUSES: TaskStatus[] = ['todo', 'in_progress', 'in_review', 'done'];

export const CreateWorkDialog: React.FC<CreateWorkDialogProps> = ({
  open,
  onOpenChange,
  surface,
  defaults,
  onCreated,
}) => {
  const { currentUser, users, teams, tasks, addTask, showToast } = useAchilles();
  const guestCollaboratorIds = useGuestCollaboratorIds();
  const isGuest = currentUser.orgRole === 'guest';
  const visibleUsers = useMemo(
    () =>
      guestCollaboratorIds
        ? users.filter((user) => user.id === currentUser.id || guestCollaboratorIds.has(user.id))
        : users,
    [users, currentUser.id, guestCollaboratorIds],
  );
  const visibleTeams = useMemo(
    () => (isGuest ? teams.filter((team) => isTeamMember(currentUser.id, team)) : teams),
    [teams, isGuest, currentUser.id],
  );
  const { state: prefs } = useWorkPrefs();
  const demoImages = useDemoWorkImages();
  const createAttachments = useDemoCreateAttachments();
  const notifier = useDemoWorkNotifier();
  const customTypes = prefs.customTypes;
  const visibleTypeOptions = useMemo(
    () => typeOptions(customTypes).filter((option) => !isGuest || option.name !== 'Request'),
    [customTypes, isGuest],
  );
  const allowed = useMemo(
    () => ({
      isGuest,
      userIds: new Set(visibleUsers.map((user) => user.id)),
      teamIds: new Set(visibleTeams.map((team) => team.id)),
    }),
    [isGuest, visibleUsers, visibleTeams],
  );
  const defaultsRef = useRef(defaults ?? {});
  defaultsRef.current = defaults ?? {};
  const [draft, setDraft] = useState<CreateDraft>(() =>
    blankDraft(surface, defaultsRef.current, currentUser.id, customTypes, allowed),
  );
  const [checklist, setChecklist] = useState<ChecklistRow[]>([]);
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [shareUploads, setShareUploads] = useState(true);
  const [descriptionUploading, setDescriptionUploading] = useState(false);
  const [editorSession, setEditorSession] = useState(0);
  const [error, setError] = useState('');
  const titleInputRef = useRef<HTMLInputElement>(null);
  const createdRef = useRef(false);

  const wasOpen = useRef(open);
  const openerRef = useRef<Element | null>(null);
  // Read while rendering: an effect here runs after the dialog has moved the focus into itself.
  if (open && !wasOpen.current) openerRef.current = document.activeElement;
  useEffect(() => {
    const prevOpen = wasOpen.current;
    wasOpen.current = open;
    if (prevOpen && !open) {
      if (!createdRef.current) demoImages.cancelPending();
      setAttachments([]);
      setShareUploads(true);
      return;
    }
    if (!open || prevOpen) return;
    createdRef.current = false;
    setDraft(blankDraft(surface, defaultsRef.current, currentUser.id, customTypes, allowed));
    setChecklist([]);
    setAttachments([]);
    setShareUploads(true);
    setDescriptionUploading(false);
    setEditorSession((n) => n + 1);
    setError('');
  }, [open, surface, currentUser.id, customTypes, allowed, demoImages.cancelPending]);

  const info = typeInfo(draft.typeName, customTypes);
  const kindShape = { issueType: info.issueType, workType: info.workType };
  const activeProjects = useMemo(
    () => (canCreateInProjects(currentUser) ? surface.projects.filter((project) => project.status !== 'archived') : []),
    [surface.projects, currentUser],
  );
  const parentTemp = useMemo(
    () => draftToTempTask({ ...draft, title: draft.title.trim() || 'Draft' }, customTypes),
    [draft, customTypes],
  );
  const parents = useMemo(
    () => (info.issueType === 'epic' ? [] : parentCandidates(parentTemp, surface.items, surface.projects)),
    [info.issueType, parentTemp, surface.items, surface.projects],
  );

  const set = <K extends keyof CreateDraft>(key: K, value: CreateDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setError('');
  };

  const changeProject = (value: string) => {
    const projectId = value === '__none__' ? '' : value;
    setDraft((prev) => {
      const parent = prev.parentId ? surface.items.find((item) => item.id === prev.parentId) : undefined;
      const keepParent = parent && (parent.projectId ?? '') === projectId;
      return { ...prev, projectId, parentId: keepParent ? prev.parentId : '' };
    });
    setError('');
  };

  const changeType = (name: string) => {
    const nextInfo = typeInfo(name, customTypes);
    setDraft((prev) => ({
      ...prev,
      typeName: name,
      parentId: nextInfo.issueType === 'epic' ? '' : prev.parentId,
      repeat: name === 'Task' ? prev.repeat : '',
    }));
    setError('');
  };

  const workPeople = useMemo<WorkPerson[]>(
    () => visibleUsers.map((user) => ({ id: user.id, name: user.name, email: user.email })),
    [visibleUsers],
  );
  const draftRecipients = useMemo(() => {
    const base = resolveWorkRecipients(
      { assigneeId: draft.assigneeId || null },
      workPeople,
      [currentUser.id],
    );
    if (base.length === 0) return base;
    const candidateItem = {
      ...draftToTempTask({ ...draft, title: draft.title.trim() || 'Draft' }, customTypes),
      reporterId: currentUser.id,
      teamId: draft.teamId && draft.teamId !== '__none__' ? draft.teamId : undefined,
      projectId: draft.projectId || undefined,
      assigneeId: draft.assigneeId || null,
    };
    const byId = new Map(visibleUsers.map((user) => [user.id, user]));
    return base.filter((person) => {
      const user = byId.get(person.id);
      return Boolean(
        user &&
          visibleWorkItems(user, [candidateItem], surface.projects, visibleTeams).length > 0,
      );
    });
  }, [
    draft,
    customTypes,
    currentUser.id,
    workPeople,
    visibleUsers,
    surface.projects,
    visibleTeams,
  ]);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (descriptionUploading) {
      setError('Wait for image uploads to finish before creating.');
      return;
    }
    if (extractBlobIdsFromMarkdown(draft.notes).length > MAX_CREATE_IMAGES) {
      setError(`Use at most ${MAX_CREATE_IMAGES} images.`);
      return;
    }
    const problem = validateCreateDraft(draft, surface.items, activeProjects, customTypes);
    if (problem) {
      setError(problem);
      return;
    }
    const acceptanceError = validateAcceptance(draft.acceptance);
    if (acceptanceError) {
      setError(acceptanceError);
      return;
    }
    const checklistResult = validateChecklistRows(checklist);
    if (!checklistResult.ok) {
      setError(checklistResult.error);
      return;
    }
    const customFields: Record<string, string> = {};
    if (isBug(kindShape)) {
      customFields.severity = draft.severity.trim();
    }
    if (isContent(kindShape)) customFields.channel = draft.channel.trim();
    if (isProposal(kindShape)) {
      customFields.account = draft.account.trim();
      customFields.seats = String(Number(draft.seats));
    }
    if (info.custom?.field) {
      const value = customFieldValue(draft.customValue, info.custom.field.type);
      if (value !== null) customFields[info.custom.field.label] = value;
    }
    const project = draft.projectId ? surface.projects.find((p) => p.id === draft.projectId) : undefined;
    const title = draft.title.trim();
    const expectedKey = nextWorkKey(tasks, project ? `${project.key}-` : undefined);
    const id = addTask({
      title,
      issueType: info.issueType,
      teamId: draft.teamId && draft.teamId !== '__none__' ? draft.teamId : undefined,
      environment: isBug(kindShape) ? draft.environment.trim() : undefined,
      stepsToReproduce: isBug(kindShape) ? draft.stepsToReproduce.trim() || undefined : undefined,
      workType: info.workType,
      projectId: draft.projectId || undefined,
      parentId: draft.parentId || undefined,
      assigneeId: draft.assigneeId || null,
      priority: draft.priority,
      status: draft.status,
      startDate: draft.startDate || '',
      dueDate: draft.dueDate || '',
      notes: draft.notes.trim() ? draft.notes : undefined,
      acceptance: draft.acceptance.trim() || undefined,
      subtasks: checklistResult.steps.length
        ? checklistResult.steps.map((step) => ({
            id: createUniqueId('sub'),
            title: step,
            done: false,
          }))
        : undefined,
      publishDate: draft.publishDate || undefined,
      repeat: draft.repeat || undefined,
      labels: draft.labels
        .split(',')
        .map((label) => label.trim())
        .filter(Boolean),
      customFields: Object.keys(customFields).length ? customFields : undefined,
      sourceType: 'personal',
      sourceLabel: project ? project.name : 'Personal To-Do',
    });
    if (!id) {
      setError('Could not create work. Check the project and parent.');
      return;
    }
    demoImages.commitUsed(draft.notes);
    createdRef.current = true;
    const stagedPlan = resolveCreateAttachmentPlan(
      attachments,
      shareUploads,
      draftRecipients,
    );
    setAttachments([]);
    setShareUploads(true);
    const createdSnapshot = {
      ...draftToTempTask({ ...draft, title }, customTypes),
      id,
      key: expectedKey,
      reporterId: currentUser.id,
      teamId: draft.teamId && draft.teamId !== '__none__' ? draft.teamId : undefined,
      projectId: draft.projectId || undefined,
      assigneeId: draft.assigneeId || null,
    };
    if (draft.assigneeId) {
      notifier.notifyAssigned(createdSnapshot, draft.assigneeId);
    }
    if (stagedPlan.length > 0) {
      createAttachments.attachToCreatedWork(createdSnapshot, stagedPlan, (workId) =>
        surface.open({ kind: 'item', id: workId }),
      );
    }
    onOpenChange(false);
    onCreated?.(id);
    // The shell gives the focus back to the control that opened the item, and this dialog is going away.
    if (openerRef.current instanceof HTMLElement) openerRef.current.focus({ preventScroll: true });
    surface.open({ kind: 'item', id });
    showToast('Work created', `${title} added to ${project ? project.name : 'Personal To-Do'}.`, 'success');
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
        initialFocus={titleInputRef}
        finalFocus={() =>
          createdRef.current
            ? (document.querySelector<HTMLElement>('aside[aria-label$="details"]') ?? false)
            : true
        }
        className="max-w-xl p-0 overflow-hidden"
      >
        <form onSubmit={submit} noValidate className="flex max-h-[84vh] flex-col">
          <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-5">
            <label className={labelClass}>
              <span>Title</span>
              <input
                ref={titleInputRef}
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
                <select value={draft.typeName} onChange={(event) => changeType(event.target.value)} className={inputClass}>
                  {visibleTypeOptions.map((option) => (
                    <option key={option.name} value={option.name}>
                      {option.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Project</span>
                <select value={draft.projectId || '__none__'} onChange={(event) => changeProject(event.target.value)} className={inputClass}>
                  <option value="__none__">No project</option>
                  {activeProjects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Parent</span>
                <select
                  value={draft.parentId || '__none__'}
                  disabled={info.issueType === 'epic'}
                  onChange={(event) => {
                    const parentId = event.target.value === '__none__' ? '' : event.target.value;
                    const parent = parentId ? surface.items.find((item) => item.id === parentId) : undefined;
                    setDraft((prev) => ({
                      ...prev,
                      parentId,
                      dueDate: parent?.dueDate || prev.dueDate,
                    }));
                    setError('');
                  }}
                  className={inputClass}
                >
                  <option value="__none__">No parent</option>
                  {parents.map((parent) => (
                    <option key={parent.id} value={parent.id}>
                      {parent.key ? `${parent.key} · ` : ''}
                      {parent.title}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Team</span>
                <select value={draft.teamId || '__none__'} onChange={(event) => set('teamId', event.target.value === '__none__' ? '' : event.target.value)} className={inputClass}>
                  <option value="__none__">No team</option>
                  {visibleTeams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Assignee</span>
                <select value={draft.assigneeId} onChange={(event) => set('assigneeId', event.target.value)} className={inputClass}>
                  <option value="">Unassigned</option>
                  {visibleUsers.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Priority</span>
                <select value={draft.priority} onChange={(event) => set('priority', event.target.value as TaskPriority)} className={inputClass}>
                  {PRIORITIES.map((priority) => (
                    <option key={priority} value={priority}>
                      {priority[0].toUpperCase() + priority.slice(1)}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Status</span>
                <select value={draft.status} onChange={(event) => set('status', event.target.value as TaskStatus)} className={inputClass}>
                  {STATUSES.map((status) => (
                    <option key={status} value={status}>
                      {status === 'todo' ? 'To do' : status === 'in_progress' ? 'In progress' : status === 'in_review' ? 'In review' : 'Done'}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                <span>Start date</span>
                <input type="date" value={draft.startDate} onChange={(event) => set('startDate', event.target.value)} className={inputClass} />
              </label>
              <label className={labelClass}>
                <span>Due date</span>
                <input type="date" value={draft.dueDate} onChange={(event) => set('dueDate', event.target.value)} className={inputClass} />
              </label>
            </div>
            {isBug(kindShape) && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className={labelClass}>
                  <span>Environment</span>
                  <input required value={draft.environment} onChange={(event) => set('environment', event.target.value)} placeholder="e.g. Web · Production" className={inputClass} />
                </label>
                <label className={labelClass}>
                  <span>Severity</span>
                  <select required value={draft.severity} onChange={(event) => set('severity', event.target.value)} className={inputClass}>
                    <option value="">Select severity</option>
                    <option value="Minor">Minor</option>
                    <option value="Major">Major</option>
                    <option value="Critical">Critical</option>
                  </select>
                </label>
              </div>
            )}
            {isContent(kindShape) && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className={labelClass}>
                  <span>Channel</span>
                  <input required value={draft.channel} onChange={(event) => set('channel', event.target.value)} placeholder="e.g. Website" className={inputClass} />
                </label>
                <label className={labelClass}>
                  <span>Publish date</span>
                  <input required type="date" value={draft.publishDate} onChange={(event) => set('publishDate', event.target.value)} className={inputClass} />
                </label>
              </div>
            )}
            {isProposal(kindShape) && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className={labelClass}>
                  <span>Account</span>
                  <input required value={draft.account} onChange={(event) => set('account', event.target.value)} placeholder="Customer or account" className={inputClass} />
                </label>
                <label className={labelClass}>
                  <span>Seats</span>
                  <input required type="number" min={1} step={1} value={draft.seats} onChange={(event) => set('seats', event.target.value)} className={inputClass} />
                </label>
              </div>
            )}
            {info.custom?.field && (
              <label className={labelClass}>
                <span>{info.custom.field.label}</span>
                <input
                  required
                  type={info.custom.field.type === 'number' ? 'number' : info.custom.field.type === 'date' ? 'date' : 'text'}
                  value={draft.customValue}
                  onChange={(event) => set('customValue', event.target.value)}
                  className={inputClass}
                />
              </label>
            )}
            {draft.typeName === 'Task' && !draft.parentId && (
              <label className={labelClass}>
                <span>Repeat after completion</span>
                <select value={draft.repeat} onChange={(event) => set('repeat', event.target.value as CreateDraft['repeat'])} className={inputClass}>
                  <option value="">Never</option>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                </select>
              </label>
            )}
            <div className={labelClass}>
              <span>Description</span>
              {open && (
                <WorkMarkdownEditor
                  key={`demo-create-work-${editorSession}`}
                  value={draft.notes}
                  onChange={(value) => set('notes', value)}
                  ariaLabel="Description"
                  placeholder="Add a description…"
                  images={demoImages.images}
                  maxLength={MAX_DESCRIPTION_LENGTH}
                  minRows={4}
                  onBusyChange={setDescriptionUploading}
                />
              )}
              <DescriptionCharNotice length={draft.notes.length} maxLength={MAX_DESCRIPTION_LENGTH} />
              {extractBlobIdsFromMarkdown(draft.notes).length > MAX_CREATE_IMAGES && (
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
                currentUserId={currentUser.id}
                isGuest={createAttachments.isGuest}
                itemLabel={draft.title.trim() || 'new work'}
              />
            )}
            <label className={labelClass}>
              <span>Labels</span>
              <input value={draft.labels} onChange={(event) => set('labels', event.target.value)} placeholder="Comma separated, e.g. release, design" className={inputClass} />
            </label>
            <CreateOptionalDetails
              open={open}
              acceptance={draft.acceptance}
              onAcceptanceChange={(value) => set('acceptance', value)}
              checklist={checklist}
              onChecklistChange={(rows) => {
                setChecklist(rows);
                setError('');
              }}
            />
            {error && (
              <p role="alert" className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
                {error}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} className="max-md:h-11">
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={descriptionUploading || draft.notes.length > MAX_DESCRIPTION_LENGTH}
              className="max-md:h-11"
            >
              Create work
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
