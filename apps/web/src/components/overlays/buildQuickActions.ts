import type React from 'react';
import {
  Bot,
  Calendar,
  CheckCircle2,
  CheckSquare,
  ClipboardList,
  Database,
  FileSpreadsheet,
  FileText,
  Mail,
  MessageSquarePlus,
  Presentation,
  UsersRound,
  Video,
} from 'lucide-react';
import { workspaceKindKey, type FeatureKey } from '../../api/access';
import { chatNav } from '../../modules/chat/state/chatNav';
import { setCreateDialogOpen as setMeetingCreateDialogOpen } from '../../modules/meetings/state/meetingsNav';
import type { ModuleId, WorkspaceAssetType } from '../../types/achilles';

export interface QuickAction {
  id: string;
  label: string;
  hint: string;
  keywords: string;
  Icon: React.FC<{ className?: string }>;
  iconClass: string;
  run: () => void;
}

interface BuildQuickActionsArgs {
  canAccess: (key: FeatureKey) => boolean;
  isGuest: boolean;
  canCreateAgent: boolean;
  setActiveModule: (module: ModuleId) => void;
  setCreateIssueModalOpen: (open: boolean) => void;
  setCreateEventModalOpen: (open: boolean) => void;
  setCreateApprovalModalOpen: (open: boolean) => void;
  setAgentDialogOpen: (open: boolean) => void;
  openComposeMail: () => void;
  createWorkspaceAsset: (type: WorkspaceAssetType) => void;
  openBaseTemplateModal: () => void;
}

const WORKSPACE_CREATES: { type: WorkspaceAssetType; label: string; keywords: string; Icon: QuickAction['Icon']; iconClass: string }[] = [
  { type: 'doc', label: 'New Document', keywords: 'doc document page write', Icon: FileText, iconClass: 'text-sky-600 dark:text-sky-400' },
  { type: 'sheet', label: 'New Spreadsheet', keywords: 'sheet spreadsheet table numbers', Icon: FileSpreadsheet, iconClass: 'text-emerald-600 dark:text-emerald-400' },
  { type: 'slide', label: 'New Presentation', keywords: 'slide deck presentation', Icon: Presentation, iconClass: 'text-amber-600 dark:text-amber-400' },
  { type: 'form', label: 'New Form', keywords: 'form survey questionnaire', Icon: ClipboardList, iconClass: 'text-rose-600 dark:text-rose-400' },
];

export function buildQuickActions({
  canAccess,
  isGuest,
  canCreateAgent,
  setActiveModule,
  setCreateIssueModalOpen,
  setCreateEventModalOpen,
  setCreateApprovalModalOpen,
  setAgentDialogOpen,
  openComposeMail,
  createWorkspaceAsset,
  openBaseTemplateModal,
}: BuildQuickActionsArgs): QuickAction[] {
  return [
    ...(canAccess('tasks')
      ? [
          {
            id: 'new-issue',
            label: 'New Issue',
            hint: 'Tasks',
            keywords: 'task ticket story bug issue',
            Icon: CheckSquare,
            iconClass: 'text-sky-600 dark:text-sky-400',
            run: () => {
              setActiveModule('tasks');
              setCreateIssueModalOpen(true);
            },
          },
        ]
      : []),
    ...(canAccess('calendar')
      ? [
          {
            id: 'new-event',
            label: 'New Event',
            hint: 'Calendar',
            keywords: 'event calendar schedule appointment',
            Icon: Calendar,
            iconClass: 'text-primary',
            run: () => {
              setActiveModule('calendar');
              setCreateEventModalOpen(true);
            },
          },
        ]
      : []),
    ...(!isGuest && canAccess('meetings')
      ? [
          {
            id: 'new-meeting',
            label: 'New Meeting',
            hint: 'Meetings',
            keywords: 'meeting video room call',
            Icon: Video,
            iconClass: 'text-emerald-600 dark:text-emerald-400',
            run: () => {
              setActiveModule('meetings');
              setMeetingCreateDialogOpen(true);
            },
          },
        ]
      : []),
    ...(!isGuest && canAccess('approvals')
      ? [
          {
            id: 'new-request',
            label: 'New Request',
            hint: 'Approvals',
            keywords: 'request approval approve sign off',
            Icon: CheckCircle2,
            iconClass: 'text-amber-600 dark:text-amber-400',
            run: () => {
              setActiveModule('approvals');
              setCreateApprovalModalOpen(true);
            },
          },
        ]
      : []),
    ...(canCreateAgent && canAccess('agents')
      ? [
          {
            id: 'new-agent',
            label: 'New Agent',
            hint: 'Agents',
            keywords: 'agent bot assistant',
            Icon: Bot,
            iconClass: 'text-primary',
            run: () => {
              setActiveModule('agents');
              setAgentDialogOpen(true);
            },
          },
        ]
      : []),
    ...WORKSPACE_CREATES.filter(({ type }) => canAccess(workspaceKindKey(type))).map(
      ({ type, ...rest }) => ({
        id: `new-${type}`,
        hint: 'Workspace',
        ...rest,
        run: () => createWorkspaceAsset(type),
      })
    ),
    ...(canAccess('workspace.base')
      ? [
          {
            id: 'new-base',
            label: 'New Base',
            hint: 'Workspace',
            keywords: 'base database records app',
            Icon: Database,
            iconClass: 'text-foreground/75',
            run: () => openBaseTemplateModal(),
          },
        ]
      : []),
    ...(!isGuest && canAccess('chat')
      ? [
          {
            id: 'new-group',
            label: 'New Group Chat',
            hint: 'Chat',
            keywords: 'group chat channel conversation',
            Icon: UsersRound,
            iconClass: 'text-sky-600 dark:text-sky-400',
            run: () => {
              setActiveModule('chat');
              chatNav.openGroupDialog([]);
            },
          },
        ]
      : []),
    ...(canAccess('chat')
      ? [
          {
            id: 'new-dm',
            label: 'New Direct Message',
            hint: 'Chat',
            keywords: 'direct message dm chat',
            Icon: MessageSquarePlus,
            iconClass: 'text-emerald-600 dark:text-emerald-400',
            run: () => {
              setActiveModule('chat');
              chatNav.openDmDialog();
            },
          },
        ]
      : []),
    ...(canAccess('mail')
      ? [
          {
            id: 'compose-email',
            label: 'Compose Email',
            hint: 'Mail',
            keywords: 'compose email mail message write',
            Icon: Mail,
            iconClass: 'text-sky-600 dark:text-sky-400',
            run: () => openComposeMail(),
          },
        ]
      : []),
  ];
}
