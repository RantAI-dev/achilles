import React from 'react';
import { MoreHorizontal } from 'lucide-react';
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from '../../../../components/ui/menu';
import type { TaskItem, TaskStatus } from '../../../../types/achilles';
import type { ApprovalAction } from '../approvals';
import { computeReadiness } from '../health';
import { getApproval, isItemDone } from '../items';
import type { ProjectTabProps } from './context';

export type DialogAction = Exclude<ApprovalAction['type'], 'approve'>;

export interface ProjectWorkMenuProps {
  item: TaskItem;
  tab: ProjectTabProps;
  canEdit: boolean;
  onOpen: () => void;
  onEdit: () => void;
  onAdvance: (to: TaskStatus) => void;
  onReopen: () => void;
  onApprove: () => void;
  onDecide: (action: DialogAction) => void;
  onHistory: () => void;
  /** Also here because small screens have no room for the row's + button. */
  onAddChild?: () => void;
}

function nextStep(status: TaskStatus): { to: TaskStatus; label: string } | null {
  if (status === 'triage' || status === 'backlog' || status === 'todo') return { to: 'in_progress', label: 'Start' };
  if (status === 'in_progress') return { to: 'in_review', label: 'Submit for review' };
  if (status === 'in_review') return { to: 'done', label: 'Complete' };
  return null;
}

export function isPublication(item: TaskItem, tab: ProjectTabProps): boolean {
  return (
    tab.delivery.itemMeta[item.id]?.role === 'publish' ||
    Boolean(item.labels?.some((label) => label.toLowerCase() === 'publication'))
  );
}

/** The steps this item can take next, so the list itself stays quiet. */
export const ProjectWorkMenu: React.FC<ProjectWorkMenuProps> = (props) => {
  const { item, tab, canEdit } = props;
  const { delivery, access, allItems, project } = tab;
  const approval = getApproval(item, delivery);
  const isEpic = item.issueType === 'epic';
  const publish = isPublication(item, tab);
  const done = isItemDone(item, delivery);
  const readiness = computeReadiness(item, allItems, delivery, project.id);
  const step = isEpic || approval || publish ? null : nextStep(item.status);
  const waiting = !readiness.ready;
  const steps: React.ReactNode[] = [];
  if (canEdit) {
    if (step) steps.push(<MenuItem key="step" disabled={waiting} onClick={() => props.onAdvance(step.to)}>{step.label}</MenuItem>);
    if (publish && !done) steps.push(<MenuItem key="publish" disabled={waiting} onClick={() => props.onAdvance('done')}>Confirm publication</MenuItem>);
    if (done && !isEpic && !approval && !publish) steps.push(<MenuItem key="reopen" onClick={props.onReopen}>Reopen</MenuItem>);
    if (approval?.status === 'pending') {
      steps.push(
        <MenuItem key="approve" disabled={waiting} onClick={props.onApprove}>Approve</MenuItem>,
        <MenuItem key="changes" onClick={() => props.onDecide('request_changes')}>Request changes</MenuItem>,
        <MenuItem key="reject" destructive onClick={() => props.onDecide('reject')}>Reject</MenuItem>,
      );
    }
    if (approval?.status === 'changes_requested') {
      steps.push(<MenuItem key="resubmit" onClick={() => props.onDecide('resubmit')}>Resubmit revision</MenuItem>);
    }
    if (approval?.status === 'rejected' && access.canManage) {
      steps.push(<MenuItem key="revise" onClick={() => props.onDecide('revise_scope')}>Revise scope</MenuItem>);
    }
  }
  return (
    <MenuRoot>
      <MenuTrigger
        aria-label={`Actions for ${item.key ?? item.title}`}
        className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-fg-3 transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 data-[popup-open]:bg-muted data-[popup-open]:text-foreground cursor-pointer max-md:h-11 max-md:w-9"
      >
        <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
      </MenuTrigger>
      <MenuContent side="bottom" align="end" sideOffset={4}>
        {steps}
        {canEdit && steps.length > 0 && waiting && !done && (
          <p className="max-w-56 px-2 pb-1.5 text-xs text-fg-3">{readiness.reasons.join('; ')}</p>
        )}
        {steps.length > 0 && <MenuSeparator />}
        <MenuItem onClick={props.onOpen}>Open</MenuItem>
        {canEdit && <MenuItem onClick={props.onEdit}>Edit</MenuItem>}
        {props.onAddChild && <MenuItem onClick={props.onAddChild}>{isEpic ? 'Add work' : 'Add child'}</MenuItem>}
        {approval && <MenuItem onClick={props.onHistory}>Decision history</MenuItem>}
      </MenuContent>
    </MenuRoot>
  );
};
