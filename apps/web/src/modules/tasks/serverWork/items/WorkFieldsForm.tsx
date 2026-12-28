import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Button } from '../../../../components/ui/button';
import { formatMutationError } from '../../../../api/errors';
import type { WorkItemDetail, PatchWorkItem } from '../../../../api/clients/work/items';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../api/clients/teams';
import { useAchilles } from '../../../../store/AchillesContext';
import { GrowingText, Prop, Section } from '../../taskDetailParts';
import { textareaClass } from '../../registryWork/formStyles';
import { MAX_DESCRIPTION_LENGTH, WorkDescriptionField } from '../../workDetail/WorkDescriptionField';
import {
  detailAboutClass,
  detailGridClass,
  detailRestClass,
  detailSideClass,
  propInputClass,
  propListClass,
} from '../../workDetail/detailStyles';
import { useWorkApi, isWorkConflict, isGuestUser } from './api';
import { projectName } from './grouping';
import { personName, type PersonOption } from './people';
import { useServerItemImages } from './useServerWorkImages';
import {
  parseCustomFields,
  sameCustomFieldsDraft,
  validateCustomFields,
  type CustomFieldsDraft,
} from './customFields';
import { WorkCustomFields } from './WorkCustomFields';

interface Draft {
  title: string;
  description: string;
  acceptance: string;
  priority: string;
  assigneeId: string;
  teamId: string;
  startOn: string;
  dueOn: string;
  publishOn: string;
  labels: string;
  custom: CustomFieldsDraft;
}

function draftFrom(detail: WorkItemDetail): Draft {
  return {
    title: detail.title,
    description: detail.description,
    acceptance: detail.acceptance,
    priority: detail.priority,
    assigneeId: detail.assigneeId ?? '',
    teamId: detail.teamId ?? '',
    startOn: detail.startOn ?? '',
    dueOn: detail.dueOn ?? '',
    publishOn: detail.publishOn ?? '',
    labels: detail.labels.join(', '),
    custom: parseCustomFields(detail.fieldValues, detail.typeKey),
  };
}

function sameDraft(a: Draft, b: Draft): boolean {
  return (
    a.title === b.title &&
    a.description === b.description &&
    a.acceptance === b.acceptance &&
    a.priority === b.priority &&
    a.assigneeId === b.assigneeId &&
    a.teamId === b.teamId &&
    a.startOn === b.startOn &&
    a.dueOn === b.dueOn &&
    a.publishOn === b.publishOn &&
    a.labels === b.labels &&
    sameCustomFieldsDraft(a.custom, b.custom)
  );
}

function parseLabels(raw: string): string[] {
  return raw
    .split(',')
    .map((label) => label.trim())
    .filter(Boolean);
}

function buildChanges(
  detail: WorkItemDetail,
  draft: Draft,
  customResult = validateCustomFields(detail.fieldValues, draft.custom, detail.typeKey),
): PatchWorkItem['changes'] {
  const changes: PatchWorkItem['changes'] = {};
  const title = draft.title.trim();
  if (title !== detail.title) changes.title = title;
  if (draft.description !== detail.description) changes.description = draft.description;
  if (draft.acceptance !== detail.acceptance) changes.acceptance = draft.acceptance;
  if (draft.priority !== detail.priority) changes.priority = draft.priority;
  if (draft.assigneeId !== (detail.assigneeId ?? '')) changes.assigneeId = draft.assigneeId || null;
  if (draft.teamId !== (detail.teamId ?? '')) changes.teamId = draft.teamId || null;
  if (draft.startOn !== (detail.startOn ?? '')) changes.startOn = draft.startOn || null;
  if (draft.dueOn !== (detail.dueOn ?? '')) changes.dueOn = draft.dueOn || null;
  if (draft.publishOn !== (detail.publishOn ?? '')) changes.publishOn = draft.publishOn || null;
  const labels = parseLabels(draft.labels);
  if (labels.join('\u0000') !== detail.labels.join('\u0000')) changes.labels = labels;
  if (customResult.ok && customResult.changed) changes.fieldValues = customResult.fieldValues;
  return changes;
}

export interface WorkFieldsFormProps {
  detail: WorkItemDetail;
  people: readonly PersonOption[];
  teams: readonly TeamResponse[];
  projects: readonly WorkProject[];
  /** Shown directly under Description, above Acceptance criteria. */
  attachments?: React.ReactNode;
  /** Blocks under the properties, such as the status. */
  side?: React.ReactNode;
  /** Everything after the fields. */
  children?: React.ReactNode;
}

export const WorkFieldsForm: React.FC<WorkFieldsFormProps> = ({
  detail,
  people,
  teams,
  projects,
  attachments,
  side,
  children,
}) => {
  // The blocks around the fields hold forms of their own, so the fields join this one by id.
  const formId = useId();
  const api = useWorkApi();
  const app = useAchilles();
  const isGuest = isGuestUser(app.currentUser.orgRole);
  const baseline = useMemo(() => draftFrom(detail), [detail]);
  const [draft, setDraft] = useState<Draft>(baseline);
  const baselineRef = useRef<Draft>(baseline);
  const itemRef = useRef(detail.id);
  const draftRef = useRef<Draft>(draft);
  draftRef.current = draft;
  const [editingDescription, setEditingDescription] = useState(false);
  const [descriptionUploading, setDescriptionUploading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const workImages = useServerItemImages(detail.id);

  useEffect(() => {
    const previous = baselineRef.current;
    const itemChanged = detail.id !== itemRef.current;
    if (itemChanged || sameDraft(draftRef.current, previous)) {
      setDraft(baseline);
    }
    if (itemChanged) {
      setEditingDescription(false);
      setDescriptionUploading(false);
      setError('');
      setNotice('');
    }
    itemRef.current = detail.id;
    baselineRef.current = baseline;
  }, [detail.id, detail.version]); // The newest server baseline for this item.

  const patchMutation = useMutation({
    mutationFn: (input: { expectedVersion: number; changes: PatchWorkItem['changes'] }) =>
      api.items.patchWorkItem(detail.id, input),
  });

  const canEdit = detail.capabilities.canEdit;
  const readOnly = !canEdit;
  const customResult = validateCustomFields(detail.fieldValues, draft.custom, detail.typeKey);
  const changes = buildChanges(detail, draft, customResult);
  const dirty = Object.keys(changes).length > 0 || !customResult.ok;
  const assigneeMissing = draft.assigneeId !== '' && !people.some((person) => person.id === draft.assigneeId);
  const teamMissing = draft.teamId !== '' && !teams.some((team) => team.id === draft.teamId);

  const assignToMe = async () => {
    if (patchMutation.isPending || readOnly || isGuest) return;
    setError('');
    setNotice('');
    try {
      const updated = await patchMutation.mutateAsync({
        expectedVersion: detail.version,
        changes: { assigneeId: app.currentUser.id },
      });
      api.putDetail(updated);
      await api.invalidate();
      const nextBase = draftFrom(updated);
      baselineRef.current = nextBase;
      setDraft((prev) => ({ ...prev, assigneeId: nextBase.assigneeId }));
      setNotice('Assigned to you.');
    } catch (caught) {
      if (isWorkConflict(caught)) {
        await api.invalidate();
        setError(`${formatMutationError(caught)} Latest values were loaded; try again.`);
      } else {
        setError(formatMutationError(caught));
      }
    }
  };

  const update = <K extends keyof Draft>(field: K, value: Draft[K]) => {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setError('');
    setNotice('');
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (patchMutation.isPending) return;
    if (readOnly) {
      setError(detail.isArchived ? 'Archived work is read-only.' : 'You cannot edit this work.');
      return;
    }
    if (descriptionUploading) {
      setError('Wait for image uploads to finish before saving.');
      return;
    }
    const title = draft.title.trim();
    if (title.length < 1 || title.length > 160) {
      setError('Use a title of 1 to 160 characters.');
      return;
    }
    if (draft.startOn && draft.dueOn && draft.startOn > draft.dueOn) {
      setError('Start date must be on or before the due date.');
      return;
    }
    if (draft.description.length > MAX_DESCRIPTION_LENGTH) {
      setError('Keep the description under 20,000 characters.');
      return;
    }
    if (draft.acceptance.length > 10_000) {
      setError('Keep acceptance criteria under 10,000 characters.');
      return;
    }
    if (!customResult.ok) {
      setError(customResult.error ?? 'Check the custom fields.');
      return;
    }
    const nextChanges = buildChanges(detail, draft, customResult);
    if (Object.keys(nextChanges).length === 0) {
      setError('No changes to save.');
      return;
    }
    setError('');
    setNotice('');
    try {
      const updated = await patchMutation.mutateAsync({
        expectedVersion: detail.version,
        changes: nextChanges,
      });
      const nextBaseline = draftFrom(updated);
      api.putDetail(updated);
      setDraft(nextBaseline);
      baselineRef.current = nextBaseline;
      setEditingDescription(false);
      setNotice('Changes saved.');
      await api.invalidate();
    } catch (caught) {
      if (isWorkConflict(caught)) {
        await api.invalidate();
        setError(
          `${formatMutationError(caught)} Latest values were loaded; review your changes and save again.`,
        );
      } else {
        setError(formatMutationError(caught));
      }
    }
  };

  return (
    <>
      <form id={formId} onSubmit={submit} noValidate />
      <GrowingText
        aria-label="Title"
        value={draft.title}
        disabled={readOnly}
        onChange={(event) => update('title', event.target.value.replace(/\n/g, ' '))}
        className="mt-3 text-[20px] font-semibold leading-snug tracking-[-0.01em] text-foreground disabled:opacity-70"
      />
      <div>
        {error && (
          <p
            role="alert"
            className="cal-tone-red mt-2 rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
          >
            {error}
          </p>
        )}
        <p role="status" aria-live="polite" className="mt-1 text-xs text-fg-2">
          {notice}
        </p>
      </div>

      <div className={detailGridClass}>
        <div className={detailAboutClass}>
          <WorkDescriptionField
            itemId={detail.id}
            savedValue={detail.description}
            draftValue={draft.description}
            editing={editingDescription}
            readOnly={readOnly}
            saving={patchMutation.isPending}
            uploading={descriptionUploading}
            images={workImages}
            showActions={false}
            onStartEdit={() => setEditingDescription(true)}
            onChange={(value) => update('description', value)}
            onCancel={() => {
              update('description', detail.description);
              setEditingDescription(false);
              setDescriptionUploading(false);
            }}
            onBusyChange={setDescriptionUploading}
          />

          {attachments}

          <Section title="Acceptance criteria">
            <textarea
              aria-label="Acceptance criteria"
              value={draft.acceptance}
              disabled={readOnly}
              onChange={(event) => update('acceptance', event.target.value)}
              placeholder="What must be true before completion?"
              rows={2}
              className={textareaClass}
            />
          </Section>

        </div>

        <div className={detailSideClass}>
          <Section title="Properties">
            <dl className={propListClass}>
              <Prop label="Project">
                <span className="truncate text-[13px] text-fg-2">
                  {projectName({ projects }, detail.projectId)}
                </span>
              </Prop>
              <Prop label="Priority">
                <select
                  aria-label="Priority"
                  value={draft.priority}
                  disabled={readOnly}
                  onChange={(event) => update('priority', event.target.value)}
                  form={formId}
                  className={propInputClass}
                >
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                  <option value="urgent">Urgent</option>
                </select>
              </Prop>
              <Prop label="Assignee">
                <div className="w-full space-y-1.5">
                  <select
                    aria-label="Assignee"
                    value={draft.assigneeId}
                    disabled={readOnly || isGuest}
                    onChange={(event) => update('assigneeId', event.target.value)}
                    form={formId}
                    className={propInputClass}
                  >
                    <option value="">Unassigned</option>
                    {assigneeMissing && (
                      <option value={draft.assigneeId}>{personName(people, draft.assigneeId)}</option>
                    )}
                    {people.map((person) => (
                      <option key={person.id} value={person.id}>
                        {person.name}
                      </option>
                    ))}
                  </select>
                  {!detail.assigneeId && canEdit && !isGuest && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={patchMutation.isPending}
                      onClick={() => void assignToMe()}
                      className="h-7 px-2 text-xs max-md:h-11"
                    >
                      Assign to me
                    </Button>
                  )}
                </div>
              </Prop>
              <Prop label="Owning team">
                <select
                  aria-label="Team"
                  value={draft.teamId || '__none__'}
                  disabled={readOnly || isGuest}
                  onChange={(event) =>
                    update('teamId', event.target.value === '__none__' ? '' : event.target.value)
                  }
                  form={formId}
                  className={propInputClass}
                >
                  <option value="__none__">No team</option>
                  {teamMissing && <option value={draft.teamId}>Current team</option>}
                  {teams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name}
                    </option>
                  ))}
                </select>
              </Prop>
              <Prop label="Start date">
                <input
                  type="date"
                  aria-label="Start date"
                  value={draft.startOn}
                  disabled={readOnly}
                  onChange={(event) => update('startOn', event.target.value)}
                  form={formId}
                  className={propInputClass}
                />
              </Prop>
              <Prop label="Due date">
                <input
                  type="date"
                  aria-label="Due date"
                  value={draft.dueOn}
                  disabled={readOnly}
                  onChange={(event) => update('dueOn', event.target.value)}
                  form={formId}
                  className={propInputClass}
                />
              </Prop>
              <Prop label="Publish date">
                <input
                  type="date"
                  aria-label="Publish date"
                  value={draft.publishOn}
                  disabled={readOnly}
                  onChange={(event) => update('publishOn', event.target.value)}
                  form={formId}
                  className={propInputClass}
                />
              </Prop>
              <Prop label="Labels">
                <input
                  aria-label="Labels"
                  value={draft.labels}
                  disabled={readOnly}
                  onChange={(event) => update('labels', event.target.value)}
                  placeholder="Comma separated"
                  form={formId}
                  className={propInputClass}
                />
              </Prop>
            </dl>
            {isGuest && canEdit && (
              <p className="mt-2 text-[11px] text-fg-3">
                Guests can update their own work details but cannot change the assignee or team.
              </p>
            )}
            <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
              {dirty && <span className="mr-auto text-[11px] text-fg-3">Unsaved changes</span>}
              <Button
                type="submit"
                form={formId}
                size="sm"
                disabled={
                  readOnly ||
                  !dirty ||
                  patchMutation.isPending ||
                  descriptionUploading ||
                  draft.description.length > MAX_DESCRIPTION_LENGTH
                }
                className="max-md:h-11"
              >
                {patchMutation.isPending ? 'Saving…' : 'Save changes'}
              </Button>
            </div>
          </Section>

          {side}
        </div>

        <div className={detailRestClass}>
          <Section title="Custom fields">
            <WorkCustomFields
              typeKey={detail.typeKey}
              draft={draft.custom}
              baseFieldValues={detail.fieldValues}
              disabled={readOnly}
              onChange={(custom) => update('custom', custom)}
            />
          </Section>
          {children}
        </div>
      </div>
    </>
  );
};
