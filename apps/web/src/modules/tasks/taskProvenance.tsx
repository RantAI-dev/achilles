import React, { useState } from 'react';
import type { DataColumn } from '../../components/ui/data-table';
import { Tooltip } from '../../components/ui/tooltip';
import type { TaskItem, TaskProject, UserProfile } from '../../types/achilles';

/** Open issues of a project: no epics, nothing still in triage or declined, nothing done. */
export const countOpenProjectIssues = (tasks: TaskItem[], projectId: string | null | undefined): number =>
  projectId
    ? tasks.filter(
        (t) =>
          t.projectId === projectId &&
          t.issueType !== 'epic' &&
          t.status !== 'triage' &&
          t.status !== 'declined' &&
          !t.completed
      ).length
    : 0;

/** Where a reported issue stands, as one short line: who is deciding, who decided, who owns it now. */
export const reportedProvenance = (
  task: TaskItem,
  project: TaskProject | undefined,
  getUser: (id: string) => UserProfile
): string => {
  const lead = project ? getUser(project.leadId) : undefined;
  const triager = task.triagedById ? getUser(task.triagedById) : undefined;
  const assignee = task.assigneeId ? getUser(task.assigneeId) : undefined;
  if (task.status === 'triage') return lead ? `Waiting for ${lead.name}` : 'General Triage';
  if (task.status === 'declined') {
    const label = task.triageDecision === 'duplicate' ? 'Duplicate' : 'Declined';
    return triager ? `${label} by ${triager.name}` : label;
  }
  if (triager && assignee) return `Accepted by ${triager.name} → ${assignee.name}`;
  if (assignee) return `Assigned to ${assignee.name}`;
  return '';
};

/** One muted line; the full text shows in a tooltip only when the cell cuts it off. */
const ProvenanceText: React.FC<{ text: string }> = ({ text }) => {
  const [cut, setCut] = useState(false);
  if (!text) return <span className="text-[13px] text-fg-3">—</span>;
  return (
    <Tooltip content={text} disabled={!cut} side="bottom" align="start">
      <span
        onPointerEnter={(e) => setCut(e.currentTarget.scrollWidth > e.currentTarget.clientWidth)}
        className="block min-w-0 max-w-full truncate text-[13px] text-fg-3"
      >
        {text}
      </span>
    </Tooltip>
  );
};

/** The Progress column of the Reported by me list. It names the assignee, so that list drops Assignee. */
export const provenanceColumn = (
  projects: TaskProject[],
  getUser: (id: string) => UserProfile
): DataColumn<TaskItem> => {
  const textOf = (t: TaskItem) =>
    reportedProvenance(t, t.projectId ? projects.find((p) => p.id === t.projectId) : undefined, getUser);
  return {
    id: 'provenance',
    header: 'Progress',
    width: 240,
    sortValue: (t) => textOf(t).toLowerCase(),
    cell: (t) => <ProvenanceText text={textOf(t)} />,
  };
};
