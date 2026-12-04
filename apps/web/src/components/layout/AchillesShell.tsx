import React, { Suspense, lazy, useCallback, useEffect, useMemo } from 'react';
import { Toaster } from 'sonner';
import { useAccess } from '../../api/AccessProvider';
import { useChatNav } from '../../modules/chat/state/chatNav';
import type { NotificationResponse } from '../../api/clients/notifications';
import { useMarkNotificationRead } from '../../api/queries/useNotifications';
import { openNotificationTarget } from '../../lib/notifications/targetNav';
import { ChatSyncProvider } from '../../modules/chat/state/useChat';
import { useAchilles } from '../../store/AchillesContext';
import type { ActorView } from '../notifications/types';
import { AgentDialog } from '../overlays/AgentDialog';
import { BaseTemplateModal } from '../overlays/BaseTemplateModal';
import { CommandPalette } from '../overlays/CommandPalette';
import { CopilotDrawer } from '../overlays/CopilotDrawer';
import { GuestShareModal } from '../overlays/GuestShareModal';
import { ProjectDialog } from '../overlays/ProjectDialog';
import { WatermarkOverlay } from '../overlays/WatermarkOverlay';
import { AppRail } from './AppRail';
import { ContextSidebar } from './ContextSidebar';
import { EmptyWorkspaceState } from './EmptyWorkspaceState';
import { NotificationSyncBridge } from './NotificationSyncBridge';
import { TopBar } from './TopBar';
import { useShellModules } from './useShellModules';
import { useViewedConversation } from './useViewedConversation';

const AdminModule = lazy(() =>
  import('../../modules/admin/AdminModule').then((m) => ({ default: m.AdminModule }))
);
const AgentsModule = lazy(() =>
  import('../../modules/agents/AgentsModule').then((m) => ({ default: m.AgentsModule }))
);
const ApprovalsModule = lazy(() =>
  import('../../modules/approvals/ApprovalsModule').then((m) => ({ default: m.ApprovalsModule }))
);
const CalendarModule = lazy(() =>
  import('../../modules/calendar/CalendarModule').then((m) => ({ default: m.CalendarModule }))
);
const ChatModule = lazy(() =>
  import('../../modules/chat/ChatModule').then((m) => ({ default: m.ChatModule }))
);
const ContactsModule = lazy(() =>
  import('../../modules/contacts/ContactsModule').then((m) => ({ default: m.ContactsModule }))
);
const DocsViewerModule = lazy(() =>
  import('../../modules/docs-viewer/DocsViewerModule').then((m) => ({ default: m.DocsViewerModule }))
);
const HomeModule = lazy(() =>
  import('../../modules/home/HomeModule').then((m) => ({ default: m.HomeModule }))
);
const MailModule = lazy(() =>
  import('../../modules/mail/MailModule').then((m) => ({ default: m.MailModule }))
);
const MeetingsModule = lazy(() =>
  import('../../modules/meetings/MeetingsModule').then((m) => ({ default: m.MeetingsModule }))
);
const TasksModule = lazy(() =>
  import('../../modules/tasks/TasksModule').then((m) => ({ default: m.TasksModule }))
);
const WorkspaceModule = lazy(() =>
  import('../../modules/workspace/WorkspaceModule').then((m) => ({ default: m.WorkspaceModule }))
);

const ModuleLoadingFallback: React.FC = () => (
  <div
    role="status"
    aria-label="Loading module"
    className="h-full w-full flex flex-col items-center justify-center gap-3 bg-background text-muted-foreground select-none"
  >
    <div className="h-5 w-5 rounded-full border-2 border-border border-t-foreground/75 animate-spin [animation-duration:650ms]" />
    <span className="text-xs font-medium tracking-tight text-muted-foreground/80">
      Loading…
    </span>
  </div>
);

export const AchillesShell: React.FC = () => {
  const {
    appMode,
    setAppMode,
    activeModule,
    setActiveModule,
    darkMode,
    currentUser,
    users,
    navigateToEntity,
  } = useAchilles();
  const { canAccess } = useAccess();
  const { activeConversationId } = useChatNav();
  const shellModules = useShellModules();
  const markOneRead = useMarkNotificationRead();
  const getActiveConversationId = useViewedConversation();

  const actorsById = useMemo(() => {
    const map = new Map<string, ActorView>();
    for (const u of users) {
      map.set(u.id, { name: u.name, avatarUrl: null });
    }
    return map;
  }, [users]);

  const resolveActor = useCallback(
    (id: string) => actorsById.get(id) ?? null,
    [actorsById]
  );

  const handleOpenToastNotification = useCallback(
    (n: NotificationResponse) => {
      if (n.isRestricted || !n.target) return;
      if (!n.isRead) {
        markOneRead.mutate(n.id);
      }
      openNotificationTarget(n, navigateToEntity);
    },
    [markOneRead, navigateToEntity]
  );

  const canAccessDocs = canAccess('docs');
  const effectiveAppMode = appMode === 'docs' && canAccessDocs ? 'docs' : 'prototype';
  const activeModuleAccessible = shellModules.includes(activeModule);
  const effectiveModule = activeModuleAccessible ? activeModule : (shellModules[0] ?? null);

  useEffect(() => {
    if (appMode === 'docs' && !canAccessDocs) {
      setAppMode('prototype');
    }
  }, [appMode, canAccessDocs, setAppMode]);

  useEffect(() => {
    if (effectiveAppMode === 'prototype' && !activeModuleAccessible && shellModules.length > 0) {
      setActiveModule(shellModules[0]);
    }
  }, [effectiveAppMode, activeModuleAccessible, shellModules, setActiveModule]);

  const canCopilot = canAccess('copilot');
  const canSearch = canAccess('search');
  const canWorkspace = canAccess('workspace');
  const canTasks = canAccess('tasks');
  const canAgents = canAccess('agents');
  const canDlp = canAccess('dlp');
  const isChatModule = effectiveModule === 'chat';
  const chatSidebarClass = isChatModule
    ? activeConversationId
      ? 'max-md:hidden'
      : 'max-md:flex-1 max-md:w-auto'
    : undefined;
  const chatMainHiddenClass = isChatModule && !activeConversationId ? 'max-md:hidden' : '';

  return (
    <ChatSyncProvider selfUserId={currentUser.id}>
      <NotificationSyncBridge
        resolveActor={resolveActor}
        onOpenNotification={handleOpenToastNotification}
        getActiveConversationId={getActiveConversationId}
      >
        <div className="h-screen w-screen overflow-hidden flex flex-col bg-background text-foreground">
          <TopBar />
    
          <div className="flex-1 flex min-h-0 overflow-hidden relative">
            {effectiveAppMode === 'prototype' ? (
              <>
                <AppRail />
                <ContextSidebar className={chatSidebarClass} />
                <div className={`relative flex-1 min-w-0 h-full overflow-hidden flex flex-col ${chatMainHiddenClass}`}>
                  <main className="flex-1 min-w-0 h-full overflow-hidden">
                    {effectiveModule === null ? (
                      <EmptyWorkspaceState />
                    ) : (
                      <Suspense fallback={<ModuleLoadingFallback />}>
                        {effectiveModule === 'home' && <HomeModule />}
                        {effectiveModule === 'agents' && <AgentsModule />}
                        {effectiveModule === 'chat' && <ChatModule />}
                        {effectiveModule === 'calendar' && <CalendarModule />}
                        {effectiveModule === 'meetings' && <MeetingsModule />}
                        {effectiveModule === 'workspace' && <WorkspaceModule />}
                        {effectiveModule === 'tasks' && <TasksModule />}
                        {effectiveModule === 'approvals' && <ApprovalsModule />}
                        {effectiveModule === 'contacts' && <ContactsModule />}
                        {effectiveModule === 'mail' && <MailModule />}
                        {effectiveModule === 'admin' && <AdminModule />}
                      </Suspense>
                    )}
                  </main>
                  {canCopilot && <CopilotDrawer dockLayer="bottom" />}
                </div>
              </>
            ) : (
              <div className="relative flex-1 min-w-0 h-full overflow-hidden flex flex-col">
                <Suspense fallback={<ModuleLoadingFallback />}>
                  <DocsViewerModule />
                </Suspense>
                {canCopilot && <CopilotDrawer dockLayer="bottom" />}
              </div>
            )}
    
            {canCopilot && <CopilotDrawer dockLayer="right" />}
          </div>
    
          {canSearch && <CommandPalette />}
          {canWorkspace && <GuestShareModal />}
          {canWorkspace && <BaseTemplateModal />}
          {canTasks && <ProjectDialog />}
          {canAgents && <AgentDialog />}
          {canDlp && <WatermarkOverlay />}
          <Toaster
            position="bottom-right"
            theme={darkMode ? 'dark' : 'light'}
            richColors
            closeButton
          />
        </div>
      </NotificationSyncBridge>
    </ChatSyncProvider>
  );
};
