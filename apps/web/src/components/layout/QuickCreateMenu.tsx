import React from 'react';
import { Menu } from '@base-ui/react/menu';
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
  PlusCircle,
  Presentation,
  UsersRound,
  Video,
} from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { getAllowedAgentVisibilities } from '../../lib/permissions';
import { chatNav } from '../../modules/chat/state/chatNav';
import { setCreateDialogOpen as setMeetingCreateDialogOpen } from '../../modules/meetings/state/meetingsNav';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { Tooltip } from '../ui/tooltip';

interface QuickCreateItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  onSelect: () => void;
}

const ITEM_CLASS =
  'flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent';

export const QuickCreateMenu: React.FC<{ navExpanded: boolean }> = ({ navExpanded }) => {
  const {
    currentUser,
    teams,
    setAppMode,
    setActiveModule,
    createWorkspaceAsset,
    openBaseTemplateModal,
    openComposeMail,
    setAgentDialogOpen,
    setCreateIssueModalOpen,
    setCreateApprovalModalOpen,
  } = useAchilles();
  const setCreateEventModalOpen = useCalendarUiStore((s) => s.setCreateEventModalOpen);
  const { canAccess } = useAccess();

  const canCreateAgent = getAllowedAgentVisibilities(currentUser, teams).length > 0;
  const isGuest = currentUser.orgRole === 'guest';

  const workItems: QuickCreateItem[] = [
    ...(canAccess('tasks')
      ? [
          {
            id: 'new-issue',
            label: 'New Issue',
            icon: <CheckSquare className="h-4 w-4 text-sky-700 dark:text-sky-400 shrink-0" />,
            onSelect: () => {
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
            icon: <Calendar className="h-4 w-4 text-primary shrink-0" />,
            onSelect: () => {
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
            icon: <Video className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0" />,
            onSelect: () => {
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
            icon: <CheckCircle2 className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0" />,
            onSelect: () => {
              setActiveModule('approvals');
              setCreateApprovalModalOpen(true);
            },
          },
        ]
      : []),
  ];

  const workspaceItems: QuickCreateItem[] = canAccess('workspace')
    ? [
        {
          id: 'new-doc',
          label: 'New Document',
          icon: <FileText className="h-4 w-4 text-sky-700 dark:text-sky-400 shrink-0" />,
          onSelect: () => createWorkspaceAsset('doc'),
        },
        {
          id: 'new-sheet',
          label: 'New Spreadsheet',
          icon: <FileSpreadsheet className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0" />,
          onSelect: () => createWorkspaceAsset('sheet'),
        },
        {
          id: 'new-slide',
          label: 'New Presentation',
          icon: <Presentation className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0" />,
          onSelect: () => createWorkspaceAsset('slide'),
        },
        {
          id: 'new-form',
          label: 'New Form',
          icon: <ClipboardList className="h-4 w-4 text-rose-700 dark:text-rose-400 shrink-0" />,
          onSelect: () => createWorkspaceAsset('form'),
        },
        {
          id: 'new-base',
          label: 'New Base',
          icon: <Database className="h-4 w-4 text-foreground/75 shrink-0" />,
          onSelect: () => openBaseTemplateModal(),
        },
      ]
    : [];

  const commsItems: QuickCreateItem[] = [
    ...(!isGuest && canAccess('chat')
      ? [
          {
            id: 'new-group',
            label: 'New Group Chat',
            icon: <UsersRound className="h-4 w-4 text-primary shrink-0" />,
            onSelect: () => {
              setAppMode('prototype');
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
            icon: (
              <MessageSquarePlus className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            ),
            onSelect: () => {
              setAppMode('prototype');
              setActiveModule('chat');
              chatNav.openDmDialog();
            },
          },
        ]
      : []),
    ...(canCreateAgent && canAccess('agents')
      ? [
          {
            id: 'new-agent',
            label: 'New Agent',
            icon: <Bot className="h-4 w-4 text-primary shrink-0" />,
            onSelect: () => setAgentDialogOpen(true),
          },
        ]
      : []),
    ...(canAccess('mail')
      ? [
          {
            id: 'compose-email',
            label: 'Compose Email',
            icon: <Mail className="h-4 w-4 text-sky-600 dark:text-sky-400 shrink-0" />,
            onSelect: () => openComposeMail(),
          },
        ]
      : []),
  ];

  const groups = [workItems, workspaceItems, commsItems].filter((g) => g.length > 0);
  if (groups.length === 0) return null;

  return (
    <Menu.Root>
      <Tooltip content="Quick create" side="right">
        <Menu.Trigger
          aria-label="Quick create"
          className={`${
            navExpanded ? 'h-8 w-8' : 'h-9 w-9'
          } rounded-lg inline-flex items-center justify-center text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40`}
        >
          <PlusCircle className="h-[18px] w-[18px]" />
        </Menu.Trigger>
      </Tooltip>

      <Menu.Portal>
        <Menu.Positioner side="right" align="start" sideOffset={8} className="z-50">
          <Menu.Popup className="w-56 rounded-xl border border-border bg-popover text-popover-foreground shadow-lg p-1.5 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            {groups.map((group, groupIndex) => (
              <React.Fragment key={group[0].id}>
                {groupIndex > 0 && <Menu.Separator className="my-1.5 border-t border-border" />}
                {group.map((item) => (
                  <Menu.Item key={item.id} onClick={item.onSelect} className={ITEM_CLASS}>
                    {item.icon}
                    <span>{item.label}</span>
                  </Menu.Item>
                ))}
              </React.Fragment>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
};
