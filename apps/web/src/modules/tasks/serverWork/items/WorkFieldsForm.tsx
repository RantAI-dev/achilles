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
import { MissingTeamOption } from './MissingTeamOption';
import { useWorkApi, isWorkConflict, isGuestUser, workKeys } from './api';
import { refusedSaveMessage } from './clashMessage';
import { rebaseDraft } from './draftRebase';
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
import { useUnknownName } from '../unknownName';
import { useCarriedState } from '../../workDetail/carriedState';

export interface Draft {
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

function sameValue(a: Draft[keyof Draft], b: Draft[keyof Draft]): boolean {
  return typeof a === 'object' ? sameCustomFieldsDraft(a, b as CustomFieldsDraft) : a === b;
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
  const unknownName = useUnknownName();
  const baseline = useMemo(() => draftFrom(detail), [detail]);
  // Carried so switching the peek between side and center keeps unsaved edits; see useCarriedState.
  const [draft, setDraft] = useCarriedState<Draft>(`${detail.id}:fields`, () => baseline);
  const baselineRef = useRef<Draft>(baseline);
  const itemRef = useRef(detail.id);
  const draftRef = useRef<Draft>(draft);
  draftRef.current = draft;
  const [editingDescription, setEditingDescription] = useCarriedState(`${detail.id}:description-editing`, () => false);
  const [descriptionUploading, setDescriptionUploading] = useState(false);
  const uploadingRef = useRef(false);
  uploadingRef.current = descriptionUploading;
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const resultRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error || notice) resultRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error, notice]);

  const versionRef = useRef(detail.version);
  // While set, a save names the older version, so the server refuses to overwrite the other change.
  const heldRef = useRef<number | null>(null);
  const clashRef = useRef(new Set<keyof Draft>());
  // The hold lasts only while a field both sides changed still differs from the server.
  const settle = (shown: Draft, latest: Draft) => {
    for (const key of clashRef.current) {
      if (sameValue(shown[key], latest[key])) clashRef.current.delete(key);
    }
    if (clashRef.current.size === 0) heldRef.current = null;
  };
  const release = () => {
    clashRef.current.clear();
    heldRef.current = null;
  };
  const follow = (latest: Draft, version: number) => {
    const next = rebaseDraft(draftRef.current, baselineRef.current, latest, sameValue);
    setDraft(next.draft);
    if (next.clashed.length) heldRef.current ??= versionRef.current;
    for (const key of next.clashed) clashRef.current.add(key);
    settle(next.draft, latest);
    baselineRef.current = latest;
    versionRef.current = version;
  };
  const workImages = useServerItemImages(detail.id);

  useEffect(() => {
    if (detail.id === itemRef.current) return follow(baseline, detail.version);
    setEditingDescription(false);
    setDescriptionUploading(false);
    setError('');
    setNotice('');
    itemRef.current = detail.id;
    release();
    baselineRef.current = baseline;
    versionRef.current = detail.version;
    setDraft(baseline);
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
      // The assignee follows the answer; every other unsaved edit stays, as with any newer copy.
      draftRef.current = { ...draftRef.current, assigneeId: baselineRef.current.assigneeId };
      if (updated.version > versionRef.current) follow(draftFrom(updated), updated.version);
      else follow(baselineRef.current, versionRef.current);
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
    if (clashRef.current.has(field)) settle({ ...draftRef.current, [field]: value }, baselineRef.current);
    setError('');
    setNotice('');
  };

  /** Only what was sent becomes clean; what was typed since stays, and stays unsaved. */
  const accept = (sent: Draft, updated: WorkItemDetail) => {
    const answer = draftFrom(updated);
    // A newer copy may have arrived meanwhile; the answer must not go over it.
    if (updated.version > versionRef.current) {
      baselineRef.current = answer;
      versionRef.current = updated.version;
    }
    const latest = baselineRef.current;
    const next = rebaseDraft(draftRef.current, sent, latest, sameValue).draft;
    release();
    for (const key of rebaseDraft(next, answer, latest, sameValue).clashed) clashRef.current.add(key);
    if (clashRef.current.size) heldRef.current = updated.version;
    setDraft(next);
    return next;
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
    const sent = draft;
    const before = baselineRef.current;
    // Fields a read has already found changed on both sides, before this save.
    const found = [...clashRef.current];
    const expectedVersion = heldRef.current ?? detail.version;
    try {
      const updated = await patchMutation.mutateAsync({ expectedVersion, changes: nextChanges });
      const shown = accept(sent, updated);
      api.putDetail(updated);
      // The reading view shows what is saved, so an unsaved text or a running upload keeps its editor.
      if (shown.description === baselineRef.current.description && !uploadingRef.current) setEditingDescription(false);
      setNotice('Changes saved.');
      await api.invalidate();
    } catch (caught) {
      if (isWorkConflict(caught)) {
        await api.invalidate();
        const latest = api.queryClient.getQueryData<WorkItemDetail>(workKeys.detail(api.scope, detail.id));
        if (latest) follow(draftFrom(latest), latest.version);
        // The reader is asked to review the latest values, so the next save is theirs to make.
        release();
        if (latest && latest.version > expectedVersion) {
          const theirs = draftFrom(latest);
          const clashed = new Set([...found, ...rebaseDraft(sent, before, theirs, sameValue).clashed]);
          setError(refusedSaveMessage(
            [...clashed].filter((key) => !sameValue(sent[key], theirs[key])),
            theirs,
            { people, teams, unknownName },
          ));
        } else {
          setError(
            `${formatMutationError(caught)} Latest values were loaded; review your changes and save again.`,
          );
        }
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
      <div className={detailGridClass}>
        <div className={detailAboutClass}>
          <WorkDescriptionField
            itemId={detail.id}
            savedValue={detail.description}
            draftValue={draft.description}
            editing={editingDescription}
            readOnly={readOnly}
            saving={patchMutation.isPending}
            typeWhileSaving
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
                      <option value={draft.assigneeId}>{personName(people, draft.assigneeId, unknownName)}</option>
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
                      onClick={(event) => {
                        // The button goes away once assigned, so focus moves to the field it fills.
                        event.currentTarget.parentElement?.querySelector('select')?.focus();
                        void assignToMe();
                      }}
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
                  {teamMissing && <MissingTeamOption teamId={draft.teamId} />}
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
            {/* The result sits by the button: on a phone the title is far above it. */}
            <div ref={resultRef} className="mt-3">
              <div>
                {error && (
                  <p
                    role="alert"
                    className="cal-tone-red mb-2 whitespace-pre-line break-words rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
                  >
                    {error}
                  </p>
                )}
                <p role="status" aria-live="polite" className="mb-1 text-right text-xs text-fg-2">
                  {notice}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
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
