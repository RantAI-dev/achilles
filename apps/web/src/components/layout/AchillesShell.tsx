import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { Toaster } from 'sonner';
import { useAccess } from '../../api/AccessProvider';
import { CallStageHostContext } from '../../modules/calls/CallStageHostContext';
import { CallLayer } from '../../modules/calls/CallLayer';
import { CallsProvider } from '../../modules/calls/CallsProvider';
import { useChatNav } from '../../modules/chat/state/chatNav';
import { useMeetingsNav } from '../../modules/meetings/state/meetingsNav';
import { ChatSyncProvider } from '../../modules/chat/state/useChat';
import { useAchilles } from '../../store/AchillesContext';
import { AgentDialog } from '../overlays/AgentDialog';
import { BaseTemplateModal } from '../overlays/BaseTemplateModal';
import { CommandPalette } from '../overlays/CommandPalette';
import { ProfileCardHost } from '../profile/ProfileCardHost';
import { CopilotDrawer } from '../overlays/CopilotDrawer';
import { GuestShareModal } from '../overlays/GuestShareModal';
import { ProjectDialog } from '../overlays/ProjectDialog';
import { WatermarkOverlay } from '../overlays/WatermarkOverlay';
import { AppRail } from './AppRail';
import { ContextSidebar } from './ContextSidebar';
import { SidebarEdgeToggle } from './SidebarEdgeToggle';
import { EmptyWorkspaceState } from './EmptyWorkspaceState';
import { CalendarPhoneScrim, useCalendarPhoneMenu } from './CalendarPhoneMenu';
import { useIsPhone } from '../../lib/phone';
import { PhoneCopilotButton } from './phone/PhoneCopilotButton';
import { usePhoneComposing } from './phone/usePhoneComposing';
import { mobilePaneClasses } from './mobilePanes';
import { NotificationSyncBridge } from './NotificationSyncBridge';
import { MeetingRosterSync } from '../../modules/meetings/state/MeetingRosterSync';
import { TopBar } from './TopBar';
import { TOASTER_PLACEMENT } from './toasterPlacement';
import { useNotificationActors } from './useNotificationActors';
import { useOpenNotification } from './useOpenNotification';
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

/** Re-mounts its content when `pageKey` changes and fades it in. The first render does not animate. */
const PageEnter: React.FC<{ pageKey: string; children: React.ReactNode }> = ({ pageKey, children }) => {
  const prev = useRef(pageKey);
  const navigated = useRef(false);
  if (prev.current !== pageKey) {
    prev.current = pageKey;
    navigated.current = true;
  }
  const animate = navigated.current;
  return (
    <div key={pageKey} className={`h-full w-full ${animate ? 'page-enter' : ''}`}>
      {children}
    </div>
  );
};

export const AchillesShell: React.FC = () => {
  const { appMode, setAppMode, activeModule, setActiveModule, darkMode, currentUser, sidebarOpen, setSidebarOpen } =
    useAchilles();
  const { canAccess } = useAccess();
  const { activeConversationId } = useChatNav();
  const shellModules = useShellModules();
  const resolveActor = useNotificationActors();
  const openNotification = useOpenNotification();
  const getActiveConversationId = useViewedConversation();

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
  const { activeMeetingId } = useMeetingsNav();
  const panes = mobilePaneClasses(effectiveModule, {
    chatConversationOpen: Boolean(activeConversationId),
    meetingOpen: activeMeetingId !== null,
  });
  const onPhoneCalendar = useCalendarPhoneMenu(effectiveModule, sidebarOpen, setSidebarOpen);
  const isPhone = useIsPhone();
  const composing = usePhoneComposing();
  // The expanded call view portals into this element (see CallStageHostContext).
  const [callStageHost, setCallStageHost] = useState<HTMLDivElement | null>(null);

  return (
    <ChatSyncProvider selfUserId={currentUser.id}>
      <NotificationSyncBridge
        resolveActor={resolveActor}
        onOpenNotification={openNotification}
        getActiveConversationId={getActiveConversationId}
      >
        <MeetingRosterSync />
        <CallsProvider>
          {/* Rail and top bar sit on the tinted canvas; work sits on inset panels (direction C). */}
          <div className="h-dvh w-screen overflow-hidden flex bg-canvas text-foreground pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] md:pb-[env(safe-area-inset-bottom)]">
            <AppRail />
            <div className="flex-1 min-w-0 flex flex-col">
              <TopBar />
              <div className="flex-1 min-h-0 flex pr-2 pb-2 max-md:p-0">
                {/* A real border, not an outer ring: the rail and top bar stack above the panel and hid
                    an outer ring's straight edges, leaving only the corner curve visible. `relative`
                    anchors the calendar phone drawer and the Copilot button, which float over the page below `md`. */}
                <div className="relative flex-1 min-w-0 h-full flex overflow-hidden rounded-2xl max-md:rounded-none max-md:border-0 border border-panel-ring bg-background">
                  {effectiveAppMode === 'prototype' ? (
                    <>
                      {onPhoneCalendar && sidebarOpen && <CalendarPhoneScrim onClose={() => setSidebarOpen(false)} />}
                      <ContextSidebar className={panes.sidebar} />
                      <SidebarEdgeToggle />
                      {isPhone && canCopilot && !composing && <PhoneCopilotButton />}
                      <main className={`relative flex-1 min-w-0 h-full overflow-hidden ${panes.main}`}>
                        {effectiveModule === null ? (
                          <EmptyWorkspaceState />
                        ) : (
                          <PageEnter pageKey={effectiveModule}>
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
                          </PageEnter>
                        )}
                        <div ref={setCallStageHost} data-call-stage-host className="pointer-events-none absolute inset-0 z-30" />
                      </main>
                    </>
                  ) : (
                    <main className="relative flex-1 min-w-0 h-full overflow-hidden flex flex-col">
                      <Suspense fallback={<ModuleLoadingFallback />}>
                        <DocsViewerModule />
                      </Suspense>
                    </main>
                  )}
                </div>
                {canCopilot && <CopilotDrawer />}
              </div>
            </div>

            {canSearch && <CommandPalette />}
            <ProfileCardHost />
            <CallStageHostContext.Provider value={callStageHost}>
              <CallLayer />
            </CallStageHostContext.Provider>
            {canWorkspace && <GuestShareModal />}
            {canWorkspace && <BaseTemplateModal />}
            {canTasks && <ProjectDialog />}
            {canAgents && <AgentDialog />}
            {canDlp && <WatermarkOverlay />}
            <Toaster
              {...TOASTER_PLACEMENT}
              theme={darkMode ? 'dark' : 'light'}
              closeButton
              visibleToasts={3}
            />
          </div>
        </CallsProvider>
      </NotificationSyncBridge>
    </ChatSyncProvider>
  );
};
