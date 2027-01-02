import React, { Suspense, useEffect, useRef, useState } from 'react';
import { Toaster } from 'sonner';
import { AchillesLoader } from '../ui/AchillesLoader';
import { useAccess } from '../../api/AccessProvider';
import { useSessionEpoch } from '../../api/RuntimeProvider';
import { CallStageHostContext } from '../../modules/calls/CallStageHostContext';
import { CallLayer } from '../../modules/calls/CallLayer';
import { CallsProvider } from '../../modules/calls/CallsProvider';
import { ChatSyncProvider } from '../../modules/chat/state/useChat';
import { useAchilles } from '../../store/AchillesContext';
import { AgentDialog } from '../overlays/AgentDialog';
import { BaseTemplateModal } from '../overlays/BaseTemplateModal';
import { CommandPalette } from '../overlays/CommandPalette';
import { ProfileCardHost } from '../profile/ProfileCardHost';
import { CopilotDrawer } from '../overlays/CopilotDrawer';
import { ProjectDialog } from '../overlays/ProjectDialog';
import { WatermarkOverlay } from '../overlays/WatermarkOverlay';
import { AppRail } from './AppRail';
import { ContextSidebar } from './ContextSidebar';
import { SidebarEdgeToggle } from './SidebarEdgeToggle';
import { EmptyWorkspaceState } from './EmptyWorkspaceState';
import { parseAppRoute } from '../../lib/routing';
import { lazyWithRetry } from '../../lib/lazyLoad';
import { LazyLoadBoundary } from '../lazy/LazyLoadBoundary';
import { ShareLinkOpener } from '../../modules/workspace/ShareLinkOpener';
import { useAccessRevokedLists } from '../../modules/workspace/useAccessRevokedLists';
import { useShareLinkEnds, useShareLinkLeaves } from '../../modules/workspace/shareLinkOpened';
import { useIsPhone } from '../../lib/phone';
import { PhoneDrawer } from './phone/PhoneDrawer';
import { PHONE_LIST_MODULES, usePhoneModuleMenu } from './phone/phoneModuleMenu';
import { PhoneTabBar } from './phone/PhoneTabBar';
import { PhoneTitleBar } from './phone/PhoneTitleBar';
import { usePhoneComposing } from './phone/usePhoneComposing';
import { usePhoneOpenItem } from './phone/usePhoneOpenItem';
import { usePhoneSwipeOpen } from './phone/usePhoneSwipeOpen';
import { mobilePaneClasses } from './mobilePanes';
import { setMailReaderOpen, useMailReaderOpen } from '../../modules/mail/mailReaderState';
import { useContactsPageOpen } from '../../modules/contacts/contactsPageState';
import { useTaskPageOpen } from '../../modules/tasks/taskPageState';
import { NotificationSyncBridge } from './NotificationSyncBridge';
import { MeetingRosterSync } from '../../modules/meetings/state/MeetingRosterSync';
import { MeetingLayer } from '../../modules/meetings/MeetingLayer';
import { TopBar } from './TopBar';
import { toasterPlacement } from './toasterPlacement';
import { useNotificationActors } from './useNotificationActors';
import { useOpenNotification } from './useOpenNotification';
import { useShellModules } from './useShellModules';
import { useViewedConversation } from './useViewedConversation';

const AdminModule = lazyWithRetry(() =>
  import('../../modules/admin/AdminModule').then((m) => ({ default: m.AdminModule }))
);
const AgentsModule = lazyWithRetry(() =>
  import('../../modules/agents/AgentsModule').then((m) => ({ default: m.AgentsModule }))
);
const ApprovalsModule = lazyWithRetry(() =>
  import('../../modules/approvals/ApprovalsModule').then((m) => ({ default: m.ApprovalsModule }))
);
const CalendarModule = lazyWithRetry(() =>
  import('../../modules/calendar/CalendarModule').then((m) => ({ default: m.CalendarModule }))
);
const ChatModule = lazyWithRetry(() =>
  import('../../modules/chat/ChatModule').then((m) => ({ default: m.ChatModule }))
);
const ContactsModule = lazyWithRetry(() =>
  import('../../modules/contacts/ContactsModule').then((m) => ({ default: m.ContactsModule }))
);
const DocsViewerModule = lazyWithRetry(() =>
  import('../../modules/docs-viewer/DocsViewerModule').then((m) => ({ default: m.DocsViewerModule }))
);
const HomeModule = lazyWithRetry(() =>
  import('../../modules/home/HomeModule').then((m) => ({ default: m.HomeModule }))
);
const MailModule = lazyWithRetry(() =>
  import('../../modules/mail/MailModule').then((m) => ({ default: m.MailModule }))
);
const TasksModule = lazyWithRetry(() =>
  import('../../modules/tasks/TasksModule').then((m) => ({ default: m.TasksModule }))
);
const WorkspaceModule = lazyWithRetry(() =>
  import('../../modules/workspace/WorkspaceModule').then((m) => ({ default: m.WorkspaceModule }))
);

const ModuleLoadingFallback: React.FC = () => (
  <AchillesLoader label="Loading…" className="h-full w-full bg-background" />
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
  const {
    appMode, setAppMode, activeModule, setActiveModule, darkMode, currentUser, sidebarOpen, setSidebarOpen,
    homeInConversation, composeMailOpen, setComposeMailOpen, driveSection, selectedSpaceId, activeAssetId,
  } = useAchilles();
  const sessionEpoch = useSessionEpoch();
  const { canAccess } = useAccess();
  const shellModules = useShellModules();
  const resolveActor = useNotificationActors();
  const openNotification = useOpenNotification();
  const getActiveConversationId = useViewedConversation();
  // Lives at the shell, not in Drive: the sidebar's Space list is here even when no file is open.
  useAccessRevokedLists();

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

  // A share link in the address on arrival: the opener consumes it once, then the Workspace
  // module shows the file it opened. Later navigations never bring the token back.
  const [shareLinkToken, setShareLinkToken] = useState<string | null>(() =>
    typeof window !== 'undefined' ? parseAppRoute(window.location.pathname).shareLinkToken : null
  );

  useShareLinkEnds(activeAssetId);

  const canCopilot = canAccess('copilot');
  const canSearch = canAccess('search');
  const canWorkspace = canAccess('workspace');
  const canTasks = canAccess('tasks');
  const canAgents = canAccess('agents');
  const canDlp = canAccess('dlp');
  const openItem = usePhoneOpenItem();
  const panes = mobilePaneClasses(effectiveModule, openItem);
  const isPhone = useIsPhone();
  usePhoneModuleMenu(isPhone, effectiveModule, sidebarOpen, setSidebarOpen);
  const composing = usePhoneComposing();
  const mailReaderOpen = useMailReaderOpen();
  const taskPageOpen = useTaskPageOpen();
  const contactsPageOpen = useContactsPageOpen();
  const inDocs = effectiveAppMode === 'docs';
  // Compose belongs to Mail: left open elsewhere, it would keep the phone's tab bar hidden.
  useEffect(() => {
    if (composeMailOpen && (inDocs || effectiveModule !== 'mail')) setComposeMailOpen(false);
  }, [composeMailOpen, inDocs, effectiveModule, setComposeMailOpen]);
  // Here, not in Mail's own mount effects: those would also close an email opened from another module.
  useEffect(() => {
    if (inDocs || effectiveModule !== 'mail') setMailReaderOpen(false);
  }, [inDocs, effectiveModule]);
  // An open conversation, meeting, email, new email or task is a full-screen page on a phone with its own back button.
  const phoneDetail =
    !inDocs &&
    ((effectiveModule === 'chat' && openItem.chatConversationOpen) ||
      (effectiveModule === 'meetings' && openItem.meetingOpen) ||
      (effectiveModule === 'mail' && (mailReaderOpen || composeMailOpen)) ||
      (effectiveModule === 'tasks' && taskPageOpen) ||
      (effectiveModule === 'contacts' && contactsPageOpen));
  const menuInRow = !isPhone || (effectiveModule !== null && PHONE_LIST_MODULES.includes(effectiveModule));
  // The phone's top buttons float over the page; every page but Home's overview (whose art runs under them) starts below.
  const floatingTop = isPhone && !phoneDetail && (inDocs || effectiveModule !== 'home' || homeInConversation);
  const showTabBar = isPhone && !composing && !phoneDetail;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => setDrawerOpen(false), [effectiveModule, effectiveAppMode, isPhone]);
  const swipe = usePhoneSwipeOpen(isPhone && !phoneDetail && !drawerOpen, () => setDrawerOpen(true));
  // The expanded call view portals into this element (see CallStageHostContext).
  const [callStageHost, setCallStageHost] = useState<HTMLDivElement | null>(null);
  // The meetings page portals into this element while it shows (see MeetingLayer).
  const [meetingSlot, setMeetingSlot] = useState<HTMLDivElement | null>(null);
  // The opener lives only while the Workspace module is on screen: leaving it for another module,
  // Docs, a Drive section or Space, a file, or another person drops the token for good, so coming
  // back never opens the link again.
  const leaves = useShareLinkLeaves();
  const inWorkspace = effectiveModule === 'workspace';
  const nav = { sessionEpoch, userId: currentUser.id, driveSection, selectedSpaceId, activeAssetId, inWorkspace, inDocs, leaves };
  const [prevNav, setPrevNav] = useState(nav);
  // While rendering, not in an effect: an answer arriving in between would open the link the person just left.
  if (shareLinkToken && (Object.keys(nav) as (keyof typeof nav)[]).some((key) => nav[key] !== prevNav[key])) {
    setPrevNav(nav);
    const stayed =
      nav.sessionEpoch === prevNav.sessionEpoch &&
      nav.userId === prevNav.userId &&
      nav.driveSection === prevNav.driveSection &&
      nav.selectedSpaceId === prevNav.selectedSpaceId &&
      // A notification asking for a file changes this too.
      nav.activeAssetId === prevNav.activeAssetId &&
      nav.leaves === prevNav.leaves &&
      (inWorkspace || !prevNav.inWorkspace) &&
      (!inDocs || prevNav.inDocs);
    if (!stayed) setShareLinkToken(null);
  }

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
          <div className="h-dvh w-screen overflow-hidden flex bg-canvas max-md:bg-background text-foreground pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] md:pb-[env(safe-area-inset-bottom)]">
            {!isPhone && <AppRail />}
            <div
              className="relative flex-1 min-w-0 flex flex-col"
              {...(showTabBar && { 'data-phone-tabbar': '', style: { '--phone-tab-clear': 'calc(max(env(safe-area-inset-bottom), 12px) + 72px)' } as React.CSSProperties })}
            >
              {isPhone ? !phoneDetail && <PhoneTitleBar module={effectiveModule} drawerOpen={drawerOpen} onOpenDrawer={() => setDrawerOpen(true)} openerRef={menuButtonRef} /> : <TopBar />}
              <div className={`flex-1 min-h-0 flex pr-2 pb-2 max-md:p-0 ${floatingTop ? 'max-md:pt-[calc(env(safe-area-inset-top)+56px)]' : ''}`}>
                {/* A real border, not an outer ring: the rail and top bar stack above the panel and hid
                    an outer ring's straight edges, leaving only the corner curve visible. */}
                <div {...swipe} className="relative flex-1 min-w-0 h-full flex overflow-hidden rounded-2xl max-md:rounded-none max-md:border-0 border border-panel-ring bg-background">
                  {/* Outside the mode switch: Docs, opened from the drawer, must not unmount it while it is open. */}
                  {isPhone && <PhoneDrawer open={drawerOpen} onOpenChange={setDrawerOpen} openerRef={menuButtonRef} />}
                  {effectiveAppMode === 'prototype' ? (
                    <>
                      {menuInRow && <ContextSidebar className={panes.sidebar} />}
                      {!isPhone && <SidebarEdgeToggle />}
                      <main className={`relative flex-1 min-w-0 h-full overflow-hidden ${panes.main}`}>
                        {shareLinkToken && canWorkspace && effectiveModule === 'workspace' && !inDocs ? (
                          <ShareLinkOpener key={shareLinkToken} token={shareLinkToken} onOpened={() => setShareLinkToken(null)} />
                        ) : effectiveModule === null ? (
                          <EmptyWorkspaceState />
                        ) : (
                          <PageEnter pageKey={effectiveModule}>
                          <LazyLoadBoundary resetKey={effectiveModule}>
                          <Suspense fallback={<ModuleLoadingFallback />}>
                            {effectiveModule === 'home' && <HomeModule />}
                            {effectiveModule === 'agents' && <AgentsModule />}
                            {effectiveModule === 'chat' && <ChatModule />}
                            {effectiveModule === 'calendar' && <CalendarModule />}
                            {effectiveModule === 'meetings' && <div ref={setMeetingSlot} data-meeting-slot className="h-full w-full" />}
                            {effectiveModule === 'workspace' && <WorkspaceModule />}
                            {effectiveModule === 'tasks' && <TasksModule />}
                            {effectiveModule === 'approvals' && <ApprovalsModule />}
                            {effectiveModule === 'contacts' && <ContactsModule />}
                            {effectiveModule === 'mail' && <MailModule />}
                            {effectiveModule === 'admin' && <AdminModule />}
                          </Suspense>
                          </LazyLoadBoundary>
                          </PageEnter>
                        )}
                        <div ref={setCallStageHost} data-call-stage-host className="pointer-events-none absolute inset-0 z-30" />
                      </main>
                    </>
                  ) : (
                    <main className="relative flex-1 min-w-0 h-full overflow-hidden flex flex-col">
                      <LazyLoadBoundary resetKey="docs" label="docs">
                        <Suspense fallback={<ModuleLoadingFallback />}>
                          <DocsViewerModule />
                        </Suspense>
                      </LazyLoadBoundary>
                    </main>
                  )}
                </div>
                {canCopilot && <CopilotDrawer />}
              </div>
              {isPhone && !phoneDetail && <PhoneTabBar hidden={composing} />}
            </div>

            {canSearch && <CommandPalette />}
            <ProfileCardHost />
            <CallStageHostContext.Provider value={callStageHost}>
              <CallLayer />
            </CallStageHostContext.Provider>
            <MeetingLayer
              slot={meetingSlot}
              active={effectiveAppMode === 'prototype' && effectiveModule === 'meetings'}
              allowed={shellModules.includes('meetings')}
              phoneDetailOpen={openItem.meetingOpen}
            />
            {canWorkspace && <BaseTemplateModal />}
            {canTasks && <ProjectDialog />}
            {canAgents && <AgentDialog />}
            {canDlp && <WatermarkOverlay />}
            <Toaster
              {...toasterPlacement(isPhone)}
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
