import React, { useEffect, useState } from 'react';
import type { TaskIssueType, TaskItem, TaskPriority, TaskStatus, UserProfile } from '../../../../types/achilles';
import type { Team } from '../../../../types/achilles';
import { dateError, validateDateRange } from '../dates';
import type { ApprovalAction } from '../approvals';
import type { AddWorkDefaults } from './context';
import {
  ButtonRow,
  DialogShell,
  Field,
  FormError,
  PrimaryButton,
  SecondaryButton,
  inputClass,
  selectClass,
  textareaClass,
} from './shared';

type DialogAction = Exclude<ApprovalAction['type'], 'approve'>;

const APPROVAL_COPY: Record<DialogAction, { title: string; label: string; confirm: string }> = {
  request_changes: { title: 'Request changes', label: 'Reason', confirm: 'Request changes' },
  resubmit: { title: 'Resubmit revision', label: 'Revision note', confirm: 'Submit revision' },
  reject: { title: 'Reject approval', label: 'Rejection reason', confirm: 'Reject approval' },
  revise_scope: { title: 'Revise scope', label: 'Scope revision note', confirm: 'Revise scope' },
};

export const ApprovalDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  item: TaskItem | null;
  action: DialogAction | null;
  onConfirm: (action: DialogAction, note: string) => string | null;
}> = ({ open, onOpenChange, item, action, onConfirm }) => {
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setNote('');
      setError('');
    }
  }, [open, action, item?.id]);

  if (!action || !item) return null;
  const copy = APPROVAL_COPY[action];
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    const failure = onConfirm(action, note);
    if (failure) {
      setError(failure);
      return;
    }
    onOpenChange(false);
  };
  return (
    <DialogShell open={open} onOpenChange={onOpenChange} title={copy.title} description={item.title}>
      <form onSubmit={submit} className="space-y-4" noValidate>
        <FormError>{error}</FormError>
        <Field label={copy.label} htmlFor={`approval-note-${action}`} hint="A note is required and kept in the approval history.">
          <textarea
            id={`approval-note-${action}`}
            className={textareaClass}
            value={note}
            maxLength={500}
            autoFocus
            onChange={(event) => setNote(event.target.value)}
          />
        </Field>
        <ButtonRow className="justify-end">
          <SecondaryButton type="button" onClick={() => onOpenChange(false)}>
            Cancel
          </SecondaryButton>
          <PrimaryButton type="submit">{copy.confirm}</PrimaryButton>
        </ButtonRow>
      </form>
    </DialogShell>
  );
};

export interface ItemEditPatch {
  title: string;
  assigneeId: string | null;
  startDate: string;
  dueDate: string;
  priority: TaskPriority;
  status?: TaskStatus;
}

export const ItemEditDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  item: TaskItem | null;
  users: UserProfile[];
  onSave: (patch: ItemEditPatch) => string | null;
}> = ({ open, onOpenChange, item, users, onSave }) => {
  const [draft, setDraft] = useState<ItemEditPatch>({
    title: '',
    assigneeId: '',
    startDate: '',
    dueDate: '',
    priority: 'medium',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');

  useEffect(() => {
    if (!open || !item) return;
    setDraft({
      title: item.title,
      assigneeId: item.assigneeId ?? null,
      startDate: item.startDate ?? '',
      dueDate: item.dueDate ?? '',
      priority: item.priority,
    });
    setErrors({});
    setFormError('');
  }, [open, item]);

  if (!item) return null;
  const assignable = users.filter((user) => user.orgRole !== 'guest');
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    const title = draft.title.trim();
    if (!title) next.title = 'Enter a title.';
    else if (title.length > 160) next.title = 'Keep the title under 160 characters.';
    const start = draft.startDate.trim();
    const due = draft.dueDate.trim();
    if (start) {
      const startErr = dateError(start, 'Start date');
      if (startErr) next.startDate = startErr;
    }
    if (due) {
      const dueErr = dateError(due, 'Due date');
      if (dueErr) next.dueDate = dueErr;
    }
    const range = validateDateRange(start, due);
    if (range) next.dueDate = range;
    setErrors(next);
    if (Object.keys(next).length) {
      setFormError('Check the highlighted fields and try again.');
      return;
    }
    setFormError('');
    const failure = onSave({ ...draft, title, startDate: start, dueDate: due });
    if (failure) {
      setFormError(failure);
      return;
    }
    onOpenChange(false);
  };

  return (
    <DialogShell open={open} onOpenChange={onOpenChange} title="Edit work item" description={item.key ?? item.title}>
      <form onSubmit={submit} className="space-y-4" noValidate>
        <FormError>{formError}</FormError>
        <Field label="Title" htmlFor="item-title" error={errors.title}>
          <input
            id="item-title"
            className={inputClass}
            value={draft.title}
            maxLength={160}
            onChange={(event) => setDraft((d) => ({ ...d, title: event.target.value }))}
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Assignee" htmlFor="item-assignee">
            <select
              id="item-assignee"
              className={selectClass}
              value={draft.assigneeId ?? ''}
              onChange={(event) => setDraft((d) => ({ ...d, assigneeId: event.target.value || null }))}
            >
              <option value="">Unassigned</option>
              {assignable.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Priority" htmlFor="item-priority">
            <select
              id="item-priority"
              className={selectClass}
              value={draft.priority}
              onChange={(event) => setDraft((d) => ({ ...d, priority: event.target.value as TaskPriority }))}
            >
              <option value="urgent">Urgent</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
          </Field>
          <Field label="Start date" htmlFor="item-start" error={errors.startDate}>
            <input
              id="item-start"
              type="date"
              className={inputClass}
              value={draft.startDate}
              onChange={(event) => setDraft((d) => ({ ...d, startDate: event.target.value }))}
            />
          </Field>
          <Field label="Due date" htmlFor="item-due" error={errors.dueDate}>
            <input
              id="item-due"
              type="date"
              className={inputClass}
              value={draft.dueDate}
              onChange={(event) => setDraft((d) => ({ ...d, dueDate: event.target.value }))}
            />
          </Field>
        </div>
        <ButtonRow className="justify-end">
          <SecondaryButton type="button" onClick={() => onOpenChange(false)}>
            Cancel
          </SecondaryButton>
          <PrimaryButton type="submit">Save changes</PrimaryButton>
        </ButtonRow>
      </form>
    </DialogShell>
  );
};

export const ReopenDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  item: TaskItem | null;
  onConfirm: (reason: string) => string | null;
}> = ({ open, onOpenChange, item, onConfirm }) => {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (open) {
      setReason('');
      setError('');
    }
  }, [open, item?.id]);
  if (!item) return null;
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!reason.trim()) {
      setError('Enter a reason for reopening this completed item.');
      return;
    }
    const failure = onConfirm(reason);
    if (failure) {
      setError(failure);
      return;
    }
    onOpenChange(false);
  };
  return (
    <DialogShell open={open} onOpenChange={onOpenChange} title="Reopen item" description={item.title}>
      <form onSubmit={submit} className="space-y-4" noValidate>
        <FormError>{error}</FormError>
        <Field label="Reason" htmlFor="reopen-item-reason" hint="Reopening sends the item back to In review.">
          <textarea
            id="reopen-item-reason"
            className={textareaClass}
            value={reason}
            maxLength={500}
            onChange={(event) => setReason(event.target.value)}
          />
        </Field>
        <ButtonRow className="justify-end">
          <SecondaryButton type="button" onClick={() => onOpenChange(false)}>
            Cancel
          </SecondaryButton>
          <PrimaryButton type="submit">Reopen item</PrimaryButton>
        </ButtonRow>
      </form>
    </DialogShell>
  );
};

export interface AddWorkPayload {
  title: string;
  issueType: TaskIssueType;
  priority: TaskPriority;
  startDate: string;
  dueDate: string;
  assigneeId: string | null;
  teamId: string;
  parentId: string;
}

export const AddWorkDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgTeams: Team[];
  users: UserProfile[];
  /** Items that can still take a child: epics, and work directly below them or on its own. */
  parents: readonly { id: string; key: string; title: string }[];
  defaults?: AddWorkDefaults;
  leadId: string;
  onCreate: (payload: AddWorkPayload) => string | null;
}> = ({ open, onOpenChange, orgTeams, users, parents, defaults, leadId, onCreate }) => {
  const [draft, setDraft] = useState<AddWorkPayload>({
    title: '',
    issueType: 'task',
    priority: 'medium',
    startDate: '',
    dueDate: '',
    assigneeId: leadId,
    teamId: '',
    parentId: '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');

  useEffect(() => {
    if (!open) return;
    setDraft({
      title: '',
      issueType: defaults?.issueType ?? 'task',
      priority: 'medium',
      startDate: '',
      dueDate: '',
      assigneeId: leadId,
      teamId: defaults?.teamId ?? '',
      parentId: defaults?.parentId ?? '',
    });
    setErrors({});
    setFormError('');
    // The defaults are read when the form opens; a later change must not wipe what was typed.
  }, [open, leadId]);

  const assignable = users.filter((user) => user.orgRole !== 'guest');
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    const title = draft.title.trim();
    if (!title) next.title = 'Enter a title.';
    else if (title.length > 160) next.title = 'Keep the title under 160 characters.';
    const start = draft.startDate.trim();
    const due = draft.dueDate.trim();
    if (start) {
      const err = dateError(start, 'Start date');
      if (err) next.startDate = err;
    }
    if (due) {
      const err = dateError(due, 'Due date');
      if (err) next.dueDate = err;
    }
    const range = validateDateRange(start, due);
    if (range) next.dueDate = range;
    setErrors(next);
    if (Object.keys(next).length) {
      setFormError('Check the highlighted fields and try again.');
      return;
    }
    setFormError('');
    const failure = onCreate({
      ...draft,
      title,
      startDate: start,
      dueDate: due,
      parentId: draft.issueType === 'epic' ? '' : draft.parentId,
    });
    if (failure) {
      setFormError(failure);
      return;
    }
    onOpenChange(false);
  };

  return (
    <DialogShell open={open} onOpenChange={onOpenChange} title={defaults?.issueType === 'epic' ? 'New epic' : 'Add work'} description={defaults?.parentId ? `Below ${parents.find((parent) => parent.id === defaults.parentId)?.title ?? 'the selected item'}` : 'Added to this project.'}>
      <form onSubmit={submit} className="space-y-4" noValidate>
        <FormError>{formError}</FormError>
        <Field label="Title" htmlFor="work-title" error={errors.title}>
          <input
            id="work-title"
            className={inputClass}
            value={draft.title}
            maxLength={160}
            placeholder="What needs to happen?"
            onChange={(event) => setDraft((d) => ({ ...d, title: event.target.value }))}
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Type" htmlFor="work-type">
            <select
              id="work-type"
              className={selectClass}
              value={draft.issueType}
              onChange={(event) => setDraft((d) => ({ ...d, issueType: event.target.value as TaskIssueType }))}
            >
              <option value="task">Task</option>
              <option value="story">Story</option>
              <option value="bug">Bug</option>
              <option value="epic">Epic</option>
            </select>
          </Field>
          <Field label="Priority" htmlFor="work-priority">
            <select
              id="work-priority"
              className={selectClass}
              value={draft.priority}
              onChange={(event) => setDraft((d) => ({ ...d, priority: event.target.value as TaskPriority }))}
            >
              <option value="urgent">Urgent</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
          </Field>
          <Field label="Team" htmlFor="work-team">
            <select
              id="work-team"
              className={selectClass}
              value={draft.teamId}
              onChange={(event) => setDraft((d) => ({ ...d, teamId: event.target.value }))}
            >
              <option value="">No team</option>
              {orgTeams.map((team) => (
                <option key={team.id} value={team.id}>
                  {team.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Assignee" htmlFor="work-assignee">
            <select
              id="work-assignee"
              className={selectClass}
              value={draft.assigneeId ?? ''}
              onChange={(event) => setDraft((d) => ({ ...d, assigneeId: event.target.value || null }))}
            >
              <option value="">Unassigned</option>
              {assignable.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Start date" htmlFor="work-start" error={errors.startDate}>
            <input
              id="work-start"
              type="date"
              className={inputClass}
              value={draft.startDate}
              onChange={(event) => setDraft((d) => ({ ...d, startDate: event.target.value }))}
            />
          </Field>
          <Field label="Due date" htmlFor="work-due" error={errors.dueDate}>
            <input
              id="work-due"
              type="date"
              className={inputClass}
              value={draft.dueDate}
              onChange={(event) => setDraft((d) => ({ ...d, dueDate: event.target.value }))}
            />
          </Field>
        </div>
        {draft.issueType !== 'epic' && parents.length > 0 && (
          <Field label="Parent" htmlFor="work-parent">
            <select
              id="work-parent"
              className={selectClass}
              value={draft.parentId}
              onChange={(event) => setDraft((d) => ({ ...d, parentId: event.target.value }))}
            >
              <option value="">No parent</option>
              {parents.map((parent) => (
                <option key={parent.id} value={parent.id}>
                  {`${parent.key} · ${parent.title}`}
                </option>
              ))}
            </select>
          </Field>
        )}
        <ButtonRow className="justify-end">
          <SecondaryButton type="button" onClick={() => onOpenChange(false)}>
            Cancel
          </SecondaryButton>
          <PrimaryButton type="submit">Create work</PrimaryButton>
        </ButtonRow>
      </form>
    </DialogShell>
  );
};
