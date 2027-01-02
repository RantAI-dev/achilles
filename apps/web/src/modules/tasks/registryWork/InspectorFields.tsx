import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { DatePicker } from '../../../components/ui/date-picker';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import { isTeamMember } from '../../../lib/permissions';
import { formatTaskDueDate, WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem, TaskProject, TaskSprint, TaskStatus, Team, UserProfile } from '../../../types/achilles';
import { useGuestCollaboratorIds } from '../../chat/useGuestCollaboratorIds';
import { Prop, Section } from '../taskDetailParts';
import { detailAboutClass, detailSideClass, propInputClass, propListClass } from '../workDetail/detailStyles';
import { PropertyPicker, type PickOption } from '../workDetail/PropertyPicker';
import { MAX_DESCRIPTION_LENGTH, WorkDescriptionField } from '../workDetail/WorkDescriptionField';
import { useCarriedState } from '../workDetail/carriedState';
import { textareaClass } from './formStyles';
import { useDemoWorkImages } from './useDemoWorkImages';
import { LabelsInput } from './LabelsInput';
import { PersonChip } from './Visuals';
import type { CustomWorkType } from './types';
import {
  applyTypePatch,
  directMoveBlocked,
  flowFor,
  isBug,
  isContent,
  isProposal,
  kindOf,
  statusForStage,
  typeInfo,
  typeOptions,
} from './workflow';
import { projectOptions } from './workRules';

const PRIORITIES: TaskItem['priority'][] = ['low', 'medium', 'high', 'urgent'];
const POINTS = ['1', '2', '3', '5', '8', '13'];

const dayLabel = (iso: string) => formatTaskDueDate(iso);

const dotFor = (color: string | undefined) =>
  color ? <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} aria-hidden="true" /> : undefined;

export interface ProductLink {
  key: string;
  name: string;
}

export interface InspectorFieldsProps {
  item: TaskItem;
  projects: TaskProject[];
  users: UserProfile[];
  teams: Team[];
  sprints: TaskSprint[];
  customTypes: CustomWorkType[];
  readOnly: boolean;
  patch: (patch: Partial<TaskItem>) => boolean;
  onTeamChange: (teamId: string | null) => void;
  onStatusChange: (status: TaskStatus) => void;
  onOpenProduct: (key: string) => void;
  productLinks: ProductLink[];
  reporter?: UserProfile;
  currentUserId?: string;
  /** Shown directly under Description, above Acceptance criteria. */
  attachments?: React.ReactNode;
  /** Shown after the properties. */
  workflow?: React.ReactNode;
  children?: React.ReactNode;
}

export const InspectorFields: React.FC<InspectorFieldsProps> = ({
  item,
  projects,
  users,
  teams,
  sprints,
  customTypes,
  readOnly,
  patch,
  onTeamChange,
  onStatusChange,
  onOpenProduct,
  productLinks,
  reporter,
  currentUserId,
  attachments,
  workflow,
  children,
}) => {
  const { currentUser } = useAchilles();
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
  const kind = kindOf(item);
  const info = typeInfo(kind, customTypes);
  const demoImages = useDemoWorkImages();
  // Carried so switching the peek between side and center keeps a half-written description.
  const [editingDescription, setEditingDescription] = useCarriedState(`${item.id}:description-editing`, () => false);
  const [descriptionDraft, setDescriptionDraft] = useCarriedState(`${item.id}:description`, () => item.notes ?? '');
  const [descriptionUploading, setDescriptionUploading] = useState(false);
  const [descriptionError, setDescriptionError] = useState('');

  // Only when another item opens here; a panel mounted again for the same item keeps its carried draft.
  const shownItem = useRef(item.id);
  useEffect(() => {
    if (shownItem.current === item.id) return;
    shownItem.current = item.id;
    demoImages.cancelPending();
    setEditingDescription(false);
    setDescriptionDraft(item.notes ?? '');
    setDescriptionUploading(false);
    setDescriptionError('');
  }, [item.id, demoImages.cancelPending]);

  useEffect(() => {
    if (!editingDescription) {
      setDescriptionDraft(item.notes ?? '');
    }
  }, [item.notes, editingDescription]);

  const saveDescription = () => {
    if (readOnly || descriptionUploading) return;
    if (descriptionDraft.length > MAX_DESCRIPTION_LENGTH) {
      setDescriptionError('Keep the description under 20,000 characters.');
      return;
    }
    const ok = patch({ notes: descriptionDraft.trim() ? descriptionDraft : undefined });
    if (!ok) {
      setDescriptionError('Could not save description. Your text was kept.');
      return;
    }
    demoImages.commitUsed(descriptionDraft);
    setDescriptionError('');
    setEditingDescription(false);
  };
  const custom = info.custom;
  const customField = custom?.field ?? null;
  const project = item.projectId ? projects.find((p) => p.id === item.projectId) : undefined;
  const typeChoices = typeOptions(customTypes);
  const flow = flowFor(item, customTypes);
  const locked = directMoveBlocked(item);
  const statusChoices: { value: string; label: string }[] = [];
  flow.forEach((label, index) => {
    statusChoices.push({ value: statusForStage(index), label });
  });
  if (item.status === 'backlog' || item.status === 'triage' || item.status === 'declined') {
    statusChoices.unshift({ value: item.status, label: item.status === 'declined' ? 'Declined' : item.status === 'triage' ? 'Triage' : 'Backlog' });
  }
  const activeProjects = projects.filter((p) => p.status !== 'archived' || p.id === item.projectId);
  const projectChoices = projectOptions(activeProjects);
  if (item.projectId && !projectChoices.some((option) => option.value === item.projectId)) {
    projectChoices.push({ value: item.projectId, label: project?.name ?? item.projectId });
  }
  const assigneeOptions: PickOption[] = [
    { value: '__none__', label: 'Unassigned' },
    ...(item.assigneeId && !visibleUsers.some((user) => user.id === item.assigneeId)
      ? [{ value: item.assigneeId, label: item.assigneeId }]
      : []),
    ...visibleUsers.map((user) => ({ value: user.id, label: user.name, icon: <UserAvatar user={user} size="xs" /> })),
  ];
  const sprintChoices = sprints.filter((sprint) => sprint.projectId === item.projectId);
  const updateCustom = (key: string, value: string) => {
    const next = { ...(item.customFields ?? {}) };
    if (value.trim()) next[key] = value;
    else delete next[key];
    patch({ customFields: Object.keys(next).length ? next : undefined });
  };

  return (
    <>
      <div className={detailAboutClass}>
        <WorkDescriptionField
          itemId={item.id}
          savedValue={item.notes ?? ''}
          draftValue={descriptionDraft}
          editing={editingDescription}
          readOnly={readOnly}
          uploading={descriptionUploading}
          images={demoImages.images}
          showActions
          error={descriptionError}
          onStartEdit={() => {
            setDescriptionDraft(item.notes ?? '');
            setDescriptionError('');
            setEditingDescription(true);
          }}
          onChange={(value) => {
            setDescriptionDraft(value);
            setDescriptionError('');
          }}
          onSave={saveDescription}
          onCancel={() => {
            demoImages.cancelPending();
            setDescriptionDraft(item.notes ?? '');
            setDescriptionError('');
            setDescriptionUploading(false);
            setEditingDescription(false);
          }}
          onBusyChange={setDescriptionUploading}
        />

        {attachments}

        <Section title="Acceptance criteria">
          <textarea
            aria-label="Acceptance criteria"
            value={item.acceptance ?? ''}
            disabled={readOnly}
            onChange={(event) => patch({ acceptance: event.target.value || undefined })}
            placeholder="What must be true before completion?"
            rows={2}
            className={textareaClass}
          />
        </Section>

        {/* The shell's resource and product blocks bring their own headings. */}
        {children ?? <>
        <Section title="Linked resources">
          <p className="text-[13px] text-fg-3">No linked resources.</p>
        </Section>

        <Section title="Product context">
          {productLinks.length ? (
            <ul className="space-y-1">
              {productLinks.map((link) => (
                <li key={link.key}>
                  <button
                    type="button"
                    onClick={() => onOpenProduct(link.key)}
                    className="inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-md px-1.5 text-left text-[13px] text-foreground hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
                  >
                    <span className="truncate underline decoration-border underline-offset-[3px]">{link.name}</span>
                    <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[13px] text-fg-3">No product linked</p>
          )}
        </Section>
        </>}
      </div>

      <div className={detailSideClass}>
        <Section title="Properties">
          <dl className={propListClass}>
            <Prop label="Type">
              <PropertyPicker
                label="Type"
                value={kind}
                disabled={readOnly}
                onChange={(next) => patch(applyTypePatch(next, customTypes))}
                options={[
                  ...typeChoices.map((option) => ({ value: option.name, label: option.name })),
                  ...(typeChoices.some((option) => option.name === kind) ? [] : [{ value: kind, label: kind }]),
                ]}
              />
            </Prop>
            <Prop label="Project">
              <PropertyPicker
                label="Project"
                value={item.projectId ?? '__none__'}
                disabled={readOnly}
                onChange={(next) =>
                  patch({
                    projectId: next === '__none__' ? undefined : next,
                    parentId: undefined,
                    epicId: undefined,
                    sprintId: undefined,
                  })
                }
                options={projectChoices.map((option) => ({
                  value: option.value,
                  label: option.label,
                  icon: dotFor(projects.find((row) => row.id === option.value)?.color),
                }))}
              />
            </Prop>
            <Prop label="Assignee">
              <div className="w-full space-y-1.5">
                <PropertyPicker
                  label="Assignee"
                  value={item.assigneeId ?? '__none__'}
                  disabled={readOnly}
                  onChange={(next) => patch({ assigneeId: next === '__none__' ? null : next })}
                  options={assigneeOptions}
                />
                {!item.assigneeId && !readOnly && currentUserId && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={(event) => {
                      // The button goes away once assigned, so focus moves to the field it fills.
                      event.currentTarget.parentElement?.querySelector<HTMLElement>('[role="combobox"]')?.focus();
                      patch({ assigneeId: currentUserId });
                    }}
                    className="h-7 px-2 text-xs max-md:h-11"
                  >
                    Assign to me
                  </Button>
                )}
              </div>
            </Prop>
            <Prop label="Owning team">
              <PropertyPicker
                label="Owning team"
                value={item.teamId ?? '__none__'}
                disabled={readOnly}
                onChange={(next) => onTeamChange(next === '__none__' ? null : next)}
                options={[
                  { value: '__none__', label: 'No team' },
                  ...(item.teamId && !visibleTeams.some((team) => team.id === item.teamId)
                    ? [{ value: item.teamId, label: 'Team not available' }]
                    : []),
                  ...visibleTeams.map((team) => ({ value: team.id, label: team.name })),
                ]}
              />
            </Prop>
            <Prop label="Status">
              <PropertyPicker
                label="Status"
                value={item.status}
                disabled={readOnly || !!locked}
                onChange={(next) => onStatusChange(next as TaskStatus)}
                options={statusChoices}
              />
            </Prop>
            <Prop label="Priority">
              <PropertyPicker
                label="Priority"
                value={item.priority}
                disabled={readOnly}
                onChange={(next) => patch({ priority: next as TaskItem['priority'] })}
                options={PRIORITIES.map((priority) => ({ value: priority, label: priority[0].toUpperCase() + priority.slice(1) }))}
              />
            </Prop>
            <Prop label="Start date">
              <DatePicker
                variant="property"
                formatLabel={dayLabel}
                nameWithValue
                todayIso={WORKSPACE_TODAY_ISO}
                aria-label="Start date"
                value={item.startDate ?? ''}
                disabled={readOnly}
                clearable
                placeholder="None"
                onValueChange={(next) => patch({ startDate: next || undefined })}
                className="mx-0 px-1.5 max-md:h-11"
              />
            </Prop>
            <Prop label="Due date">
              <DatePicker
                variant="property"
                formatLabel={dayLabel}
                nameWithValue
                todayIso={WORKSPACE_TODAY_ISO}
                aria-label="Due date"
                value={item.dueDate ?? ''}
                disabled={readOnly}
                clearable
                placeholder="None"
                onValueChange={(next) => patch({ dueDate: next || undefined })}
                className="mx-0 px-1.5 max-md:h-11"
              />
            </Prop>
            <Prop label="Estimate">
              <PropertyPicker
                label="Estimate"
                value={item.storyPoints !== undefined ? String(item.storyPoints) : '__none__'}
                disabled={readOnly}
                onChange={(next) => patch({ storyPoints: next === '__none__' ? undefined : Number.parseInt(next, 10) })}
                options={[
                  { value: '__none__', label: 'None' },
                  ...POINTS.map((point) => ({ value: point, label: `${point} ${point === '1' ? 'point' : 'points'}` })),
                ]}
              />
            </Prop>
            {item.projectId && item.issueType !== 'epic' && (
              <Prop label="Sprint">
                <PropertyPicker
                  label="Sprint"
                  value={item.sprintId ?? '__none__'}
                  disabled={readOnly}
                  onChange={(next) => patch({ sprintId: next === '__none__' ? undefined : next })}
                  options={[
                    { value: '__none__', label: 'Backlog' },
                    ...sprintChoices.map((sprint) => ({
                      value: sprint.id,
                      label: `${sprint.name}${sprint.status === 'active' ? ' · active' : ''}`,
                    })),
                  ]}
                />
              </Prop>
            )}
            <Prop label="Labels">
              <LabelsInput
                key={item.id}
                labels={item.labels}
                readOnly={readOnly}
                onCommit={(labels) => patch({ labels })}
              />
            </Prop>
            {item.sourceLabel && (
              <Prop label="Source">
                <span className="truncate text-[13px] text-fg-2">{item.sourceLabel}</span>
              </Prop>
            )}
            {reporter && (
              <Prop label="Reported by">
                <PersonChip user={reporter} />
              </Prop>
            )}
          </dl>
        </Section>

        {isBug(item) && (
          <Section title="Bug fields">
            <dl className={propListClass}>
              <Prop label="Severity">
                <PropertyPicker
                  label="Severity"
                  value={item.customFields?.severity ?? '__none__'}
                  disabled={readOnly}
                  placeholder="Not set"
                  onChange={(next) => updateCustom('severity', next === '__none__' ? '' : next)}
                  options={[
                    { value: '__none__', label: 'Not set' },
                    ...['Minor', 'Major', 'Critical'].map((level) => ({ value: level, label: level })),
                  ]}
                />
              </Prop>
              <Prop label="Environment">
                <input
                  aria-label="Environment"
                  value={item.environment ?? ''}
                  disabled={readOnly}
                  onChange={(event) => patch({ environment: event.target.value || undefined })}
                  placeholder="Not set"
                  className={propInputClass}
                />
              </Prop>
            </dl>
            <label className="mt-3 flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
              <span>Steps to reproduce</span>
              <textarea
                aria-label="Steps to reproduce"
                value={item.stepsToReproduce ?? ''}
                disabled={readOnly}
                onChange={(event) => patch({ stepsToReproduce: event.target.value || undefined })}
                rows={3}
                className={textareaClass}
              />
            </label>
          </Section>
        )}

        {isContent(item) && (
          <Section title="Content fields">
            <dl className={propListClass}>
              <Prop label="Channel">
                <input
                  aria-label="Channel"
                  value={item.customFields?.channel ?? ''}
                  disabled={readOnly}
                  onChange={(event) => updateCustom('channel', event.target.value)}
                  placeholder="Not set"
                  className={propInputClass}
                />
              </Prop>
              <Prop label="Publish date">
                <DatePicker
                  variant="property"
                formatLabel={dayLabel}
                nameWithValue
                todayIso={WORKSPACE_TODAY_ISO}
                  aria-label="Publish date"
                  value={item.publishDate ?? ''}
                  disabled={readOnly}
                  clearable
                  placeholder="Not set"
                  onValueChange={(next) => patch({ publishDate: next || undefined })}
                  className="mx-0 px-1.5 max-md:h-11"
                />
              </Prop>
            </dl>
          </Section>
        )}

        {isProposal(item) && (
          <Section title="Proposal fields">
            <dl className={propListClass}>
              <Prop label="Account">
                <input
                  aria-label="Account"
                  value={item.customFields?.account ?? ''}
                  disabled={readOnly}
                  onChange={(event) => updateCustom('account', event.target.value)}
                  placeholder="Not set"
                  className={propInputClass}
                />
              </Prop>
              <Prop label="Seats">
                <input
                  type="number"
                  min={1}
                  step={1}
                  aria-label="Seats"
                  value={item.customFields?.seats ?? ''}
                  disabled={readOnly}
                  onChange={(event) => updateCustom('seats', event.target.value)}
                  placeholder="Not set"
                  className={propInputClass}
                />
              </Prop>
            </dl>
          </Section>
        )}

        {customField && (
          <Section title={`${item.workType ?? 'Custom'} fields`}>
            <dl className={propListClass}>
              <Prop label={customField.label}>
                {customField.type === 'date' ? (
                  <DatePicker
                    variant="property"
                formatLabel={dayLabel}
                nameWithValue
                todayIso={WORKSPACE_TODAY_ISO}
                    aria-label={customField.label}
                    value={item.customFields?.[customField.label] ?? ''}
                    disabled={readOnly}
                    clearable
                    placeholder="Not set"
                    onValueChange={(next) => updateCustom(customField.label, next)}
                    className="mx-0 px-1.5 max-md:h-11"
                  />
                ) : (
                <input
                  type={customField.type === 'number' ? 'number' : 'text'}
                  aria-label={customField.label}
                  value={item.customFields?.[customField.label] ?? ''}
                  disabled={readOnly}
                  onChange={(event) => updateCustom(customField.label, event.target.value)}
                  placeholder="Not set"
                  className={propInputClass}
                />
                )}
              </Prop>
            </dl>
          </Section>
        )}

        {workflow}
      </div>
    </>
  );
};
