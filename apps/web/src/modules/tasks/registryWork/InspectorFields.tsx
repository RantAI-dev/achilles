import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { isTeamMember } from '../../../lib/permissions';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem, TaskProject, TaskSprint, TaskStatus, Team, UserProfile } from '../../../types/achilles';
import { useGuestCollaboratorIds } from '../../chat/useGuestCollaboratorIds';
import { Prop, Section } from '../taskDetailParts';
import { detailAboutClass, detailSideClass, propInputClass, propListClass } from '../workDetail/detailStyles';
import { MAX_DESCRIPTION_LENGTH, WorkDescriptionField } from '../workDetail/WorkDescriptionField';
import { textareaClass } from './formStyles';
import { useDemoWorkImages } from './useDemoWorkImages';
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

function parseUniqueLabels(raw: string): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    labels.push(trimmed);
  }
  return labels;
}

const LabelsInput: React.FC<{
  labels: readonly string[] | undefined;
  readOnly: boolean;
  onCommit: (labels: string[]) => boolean;
}> = ({ labels, readOnly, onCommit }) => {
  const formatted = (labels ?? []).join(', ');
  const labelsKey = (labels ?? []).join('\u0000');
  const [text, setText] = useState(formatted);
  const dirtyRef = useRef(false);
  const latestRef = useRef({ text, labelsKey, readOnly, onCommit });
  latestRef.current = { text, labelsKey, readOnly, onCommit };

  useEffect(() => {
    if (!dirtyRef.current) setText(formatted);
  }, [formatted]);

  useEffect(() => {
    return () => {
      if (!dirtyRef.current) return;
      const latest = latestRef.current;
      if (latest.readOnly) return;
      const parsed = parseUniqueLabels(latest.text);
      if (parsed.join('\u0000') !== latest.labelsKey) {
        latest.onCommit(parsed);
      }
    };
  }, []);

  const commit = (raw: string) => {
    dirtyRef.current = false;
    if (readOnly) {
      setText(formatted);
      return;
    }
    const parsed = parseUniqueLabels(raw);
    setText(parsed.join(', '));
    if (parsed.join('\u0000') !== labelsKey) {
      onCommit(parsed);
    }
  };

  return (
    <input
      aria-label="Labels"
      value={text}
      disabled={readOnly}
      onChange={(event) => {
        dirtyRef.current = true;
        setText(event.target.value);
      }}
      onBlur={(event) => commit(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commit(event.currentTarget.value);
        }
      }}
      placeholder="Comma separated"
      className={propInputClass}
    />
  );
};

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
  const [editingDescription, setEditingDescription] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState(item.notes ?? '');
  const [descriptionUploading, setDescriptionUploading] = useState(false);
  const [descriptionError, setDescriptionError] = useState('');

  useEffect(() => {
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
              <select
                aria-label="Type"
                value={kind}
                disabled={readOnly}
                onChange={(event) => patch(applyTypePatch(event.target.value, customTypes))}
                className={propInputClass}
              >
                {typeChoices.map((option) => (
                  <option key={option.name} value={option.name}>
                    {option.name}
                  </option>
                ))}
                {!typeChoices.some((option) => option.name === kind) && <option value={kind}>{kind}</option>}
              </select>
            </Prop>
            <Prop label="Project">
              <select
                aria-label="Project"
                value={item.projectId ?? '__none__'}
                disabled={readOnly}
                onChange={(event) =>
                  patch({
                    projectId: event.target.value === '__none__' ? undefined : event.target.value,
                    parentId: undefined,
                    epicId: undefined,
                    sprintId: undefined,
                  })
                }
                className={propInputClass}
              >
                {projectChoices.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </Prop>
            <Prop label="Assignee">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <select
                  aria-label="Assignee"
                  value={item.assigneeId ?? ''}
                  disabled={readOnly}
                  onChange={(event) => patch({ assigneeId: event.target.value || null })}
                  className={propInputClass}
                >
                  <option value="">Unassigned</option>
                  {item.assigneeId && !visibleUsers.some((user) => user.id === item.assigneeId) && (
                    <option value={item.assigneeId}>{item.assigneeId}</option>
                  )}
                  {visibleUsers.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.name}
                    </option>
                  ))}
                </select>
                {!item.assigneeId && !readOnly && currentUserId && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => patch({ assigneeId: currentUserId })}
                    className="h-7 px-2 text-xs max-md:h-11"
                  >
                    Assign to me
                  </Button>
                )}
              </div>
            </Prop>
            <Prop label="Owning team">
              <select
                aria-label="Owning team"
                value={item.teamId ?? '__none__'}
                disabled={readOnly}
                onChange={(event) => onTeamChange(event.target.value === '__none__' ? null : event.target.value)}
                className={propInputClass}
              >
                <option value="__none__">No team</option>
                {item.teamId && !visibleTeams.some((team) => team.id === item.teamId) && (
                  <option value={item.teamId}>Team not available</option>
                )}
                {visibleTeams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.name}
                  </option>
                ))}
              </select>
            </Prop>
            <Prop label="Status">
              <select
                aria-label="Status"
                value={item.status}
                disabled={readOnly || !!locked}
                onChange={(event) => onStatusChange(event.target.value as TaskStatus)}
                className={propInputClass}
              >
                {statusChoices.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </Prop>
            <Prop label="Priority">
              <select
                aria-label="Priority"
                value={item.priority}
                disabled={readOnly}
                onChange={(event) => patch({ priority: event.target.value as TaskItem['priority'] })}
                className={propInputClass}
              >
                {PRIORITIES.map((priority) => (
                  <option key={priority} value={priority}>
                    {priority[0].toUpperCase() + priority.slice(1)}
                  </option>
                ))}
              </select>
            </Prop>
            <Prop label="Start date">
              <input
                type="date"
                aria-label="Start date"
                value={item.startDate ?? ''}
                disabled={readOnly}
                onChange={(event) => patch({ startDate: event.target.value })}
                className={propInputClass}
              />
            </Prop>
            <Prop label="Due date">
              <input
                type="date"
                aria-label="Due date"
                value={item.dueDate ?? ''}
                disabled={readOnly}
                onChange={(event) => patch({ dueDate: event.target.value })}
                className={propInputClass}
              />
            </Prop>
            <Prop label="Estimate">
              <select
                aria-label="Estimate"
                value={item.storyPoints !== undefined ? String(item.storyPoints) : '__none__'}
                disabled={readOnly}
                onChange={(event) =>
                  patch({
                    storyPoints:
                      event.target.value === '__none__' ? undefined : Number.parseInt(event.target.value, 10),
                  })
                }
                className={propInputClass}
              >
                <option value="__none__">None</option>
                {POINTS.map((point) => (
                  <option key={point} value={point}>
                    {point} {point === '1' ? 'point' : 'points'}
                  </option>
                ))}
              </select>
            </Prop>
            {item.projectId && item.issueType !== 'epic' && (
              <Prop label="Sprint">
                <select
                  aria-label="Sprint"
                  value={item.sprintId ?? ''}
                  disabled={readOnly}
                  onChange={(event) => patch({ sprintId: event.target.value || undefined })}
                  className={propInputClass}
                >
                  <option value="">Backlog</option>
                  {sprintChoices.map((sprint) => (
                    <option key={sprint.id} value={sprint.id}>
                      {sprint.name}
                      {sprint.status === 'active' ? ' · active' : ''}
                    </option>
                  ))}
                </select>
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
                <select
                  aria-label="Severity"
                  value={item.customFields?.severity ?? ''}
                  disabled={readOnly}
                  onChange={(event) => updateCustom('severity', event.target.value)}
                  className={propInputClass}
                >
                  <option value="">Not set</option>
                  <option value="Minor">Minor</option>
                  <option value="Major">Major</option>
                  <option value="Critical">Critical</option>
                </select>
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
                <input
                  type="date"
                  aria-label="Publish date"
                  value={item.publishDate ?? ''}
                  disabled={readOnly}
                  onChange={(event) => patch({ publishDate: event.target.value || undefined })}
                  className={propInputClass}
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
                <input
                  type={customField.type === 'number' ? 'number' : customField.type === 'date' ? 'date' : 'text'}
                  aria-label={customField.label}
                  value={item.customFields?.[customField.label] ?? ''}
                  disabled={readOnly}
                  onChange={(event) => updateCustom(customField.label, event.target.value)}
                  placeholder="Not set"
                  className={propInputClass}
                />
              </Prop>
            </dl>
          </Section>
        )}

        {workflow}
      </div>
    </>
  );
};
