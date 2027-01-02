import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, ChevronDown } from 'lucide-react';
import { cn } from '../../../lib/cn';
import { Button } from '../../../components/ui/button';
import { DatePicker } from '../../../components/ui/date-picker';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import { isTeamMember } from '../../../lib/permissions';
import { formatTaskDueDate, WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem, TaskProject, TaskSprint, Team, UserProfile } from '../../../types/achilles';
import { useGuestCollaboratorIds } from '../../chat/useGuestCollaboratorIds';
import { Prop, Section } from '../taskDetailParts';
import { detailAboutClass, propListClass } from '../workDetail/detailStyles';
import { PropertyPicker, type PickOption } from '../workDetail/PropertyPicker';
import { MAX_DESCRIPTION_LENGTH, WorkDescriptionField } from '../workDetail/WorkDescriptionField';
import { useCarriedState } from '../workDetail/carriedState';
import { textareaClass } from './formStyles';
import { useDemoWorkImages } from './useDemoWorkImages';
import type { AddKey } from './InspectorAddRow';
import { InspectorTypeFields } from './InspectorTypeFields';
import { LabelsInput } from './LabelsInput';
import { PersonChip } from './Visuals';
import type { CustomWorkType } from './types';
import { applyTypePatch, kindOf, typeOptions } from './workflow';
import { projectOptions } from './workRules';

const PRIORITIES: TaskItem['priority'][] = ['low', 'medium', 'high', 'urgent'];
const POINTS = ['1', '2', '3', '5', '8', '13'];

// Groups keep their own spacing: the shared side column draws a rule between sections, and these read as one panel.
const sideClass =
  'min-w-0 @2xl/detail:col-start-2 @2xl/detail:row-span-2 @2xl/detail:row-start-1 @2xl/detail:mt-7 @2xl/detail:border-l @2xl/detail:border-border @2xl/detail:pl-6';
const groupClass = 'mt-6';
const groupTitleClass = 'mb-1 text-xs font-medium text-fg-3';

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
  onOpenProduct: (key: string) => void;
  productLinks: ProductLink[];
  reporter?: UserProfile;
  currentUserId?: string;
  /** Shown directly under Description, above Acceptance criteria. */
  attachments?: React.ReactNode;
  /** Which of the sections that can be empty show; the rest wait behind the Add row. */
  shown?: (key: AddKey) => boolean;
  /** A narrow panel: properties come first, and the less used groups wait behind "More properties". */
  compact?: boolean;
  product?: React.ReactNode;
  /** The status and its next step, above the properties. */
  status?: React.ReactNode;
  watchers?: React.ReactNode;
  repeat?: React.ReactNode;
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
  onOpenProduct,
  productLinks,
  reporter,
  currentUserId,
  attachments,
  shown = () => true,
  compact = false,
  product,
  status,
  watchers,
  repeat,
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
  const demoImages = useDemoWorkImages();
  // Carried so switching the peek between side and center keeps a half-written description.
  const [editingDescription, setEditingDescription] = useCarriedState(`${item.id}:description-editing`, () => false);
  const [moreOpen, setMoreOpen] = useState(false);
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
  const project = item.projectId ? projects.find((p) => p.id === item.projectId) : undefined;
  const typeChoices = typeOptions(customTypes);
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

  const about = (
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

        {shown('attachment') && <div data-add-target="attachment">{attachments}</div>}

        {shown('criteria') && <div data-add-target="criteria"><Section title="Acceptance criteria">
          <textarea
            aria-label="Acceptance criteria"
            value={item.acceptance ?? ''}
            disabled={readOnly}
            onChange={(event) => patch({ acceptance: event.target.value || undefined })}
            placeholder="What must be true before completion?"
            rows={2}
            className={textareaClass}
          />
        </Section></div>}

        {/* The shell's resource and product blocks bring their own headings. */}
        {children ?? (
          <Section title="Linked resources">
            <p className="text-[13px] text-fg-3">No linked resources.</p>
          </Section>
        )}

        {shown('product') && <div data-add-target="product">{product ?? <Section title="Product context">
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
        </Section>}</div>}
      </div>
  );
  const side = (
      <div className={cn(sideClass, compact && 'border-b border-border pb-4')}>
        {status && <div className="mt-7 @2xl/detail:mt-0">{status}</div>}
        <section className={groupClass}>
          <h3 className={groupTitleClass}>Details</h3>
          <dl className={propListClass}>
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
            <Prop label="Priority">
              <PropertyPicker
                label="Priority"
                value={item.priority}
                disabled={readOnly}
                onChange={(next) => patch({ priority: next as TaskItem['priority'] })}
                options={PRIORITIES.map((priority) => ({ value: priority, label: priority[0].toUpperCase() + priority.slice(1) }))}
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
            <Prop label="Labels">
              <LabelsInput
                key={item.id}
                labels={item.labels}
                readOnly={readOnly}
                onCommit={(labels) => patch({ labels })}
              />
            </Prop>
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
          </dl>
        </section>
        <section className={groupClass}>
          <h3 className={groupTitleClass}>Dates</h3>
          <dl className={propListClass}>
            <Prop label="Start date">
              <DatePicker
                variant="property"
                nameWithValue
                formatLabel={dayLabel}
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
                nameWithValue
                formatLabel={dayLabel}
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
          </dl>
        </section>
        {(!compact || moreOpen) && <>
        <section className={groupClass}>
          <h3 className={groupTitleClass}>People</h3>
          <dl className={propListClass}>
            {reporter && (
              <Prop label="Reported by">
                <PersonChip user={reporter} />
              </Prop>
            )}
            <Prop label="Watchers">{watchers}</Prop>
          </dl>
        </section>
        <section className={groupClass}>
          <h3 className={groupTitleClass}>More</h3>
          <dl className={propListClass}>
            <Prop label="Repeat">{repeat}</Prop>
            {item.sourceLabel && (
              <Prop label="Source">
                <span className="truncate text-[13px] text-fg-2">{item.sourceLabel}</span>
              </Prop>
            )}
          </dl>
        </section>

        <InspectorTypeFields item={item} customTypes={customTypes} readOnly={readOnly} patch={patch} />
        </>}
        {compact && (
          <button
            type="button"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((open) => !open)}
            className="mt-2 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-[13px] text-fg-2 transition-colors duration-150 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
          >
            <ChevronDown className={cn('h-3.5 w-3.5 transition-transform duration-200 motion-reduce:transition-none', moreOpen && 'rotate-180')} />
            {moreOpen ? 'Fewer properties' : 'More properties'}
          </button>
        )}

      </div>
  );

  // A narrow panel puts the properties first in reading order too, not only on screen.
  return compact ? <>{side}{about}</> : <>{about}{side}</>;
};
