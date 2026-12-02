import React, { Suspense, lazy } from 'react';
import { Toaster } from 'sonner';
import { AppRail } from './components/layout/AppRail';
import { ContextSidebar } from './components/layout/ContextSidebar';
import { TopBar } from './components/layout/TopBar';
import { AgentDialog } from './components/overlays/AgentDialog';
import { BaseTemplateModal } from './components/overlays/BaseTemplateModal';
import { CommandPalette } from './components/overlays/CommandPalette';
import { CopilotDrawer } from './components/overlays/CopilotDrawer';
import { GuestShareModal } from './components/overlays/GuestShareModal';
import { ProjectDialog } from './components/overlays/ProjectDialog';
import { WatermarkOverlay } from './components/overlays/WatermarkOverlay';
import { TooltipProvider } from './components/ui/tooltip';
import { canAccessAdminConsole } from './lib/permissions';
import { AchillesProvider, useAchilles } from './store/AchillesContext';

const AdminModule = lazy(() =>
  import('./modules/admin/AdminModule').then((m) => ({ default: m.AdminModule }))
);
const AgentsModule = lazy(() =>
  import('./modules/agents/AgentsModule').then((m) => ({ default: m.AgentsModule }))
);
const ApprovalsModule = lazy(() =>
  import('./modules/approvals/ApprovalsModule').then((m) => ({ default: m.ApprovalsModule }))
);
const CalendarModule = lazy(() =>
  import('./modules/calendar/CalendarModule').then((m) => ({ default: m.CalendarModule }))
);
const ChatModule = lazy(() =>
  import('./modules/chat/ChatModule').then((m) => ({ default: m.ChatModule }))
);
const ContactsModule = lazy(() =>
  import('./modules/contacts/ContactsModule').then((m) => ({ default: m.ContactsModule }))
);
const DocsViewerModule = lazy(() =>
  import('./modules/docs-viewer/DocsViewerModule').then((m) => ({ default: m.DocsViewerModule }))
);
const HomeModule = lazy(() =>
  import('./modules/home/HomeModule').then((m) => ({ default: m.HomeModule }))
);
const MailModule = lazy(() =>
  import('./modules/mail/MailModule').then((m) => ({ default: m.MailModule }))
);
const MeetingsModule = lazy(() =>
  import('./modules/meetings/MeetingsModule').then((m) => ({ default: m.MeetingsModule }))
);
const TasksModule = lazy(() =>
  import('./modules/tasks/TasksModule').then((m) => ({ default: m.TasksModule }))
);
const WorkspaceModule = lazy(() =>
  import('./modules/workspace/WorkspaceModule').then((m) => ({ default: m.WorkspaceModule }))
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

const AchillesShell: React.FC = () => {
  const { appMode, activeModule, darkMode, currentUser } = useAchilles();

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-background text-foreground">
      <TopBar />

      <div className="flex-1 flex min-h-0 overflow-hidden relative">
        {appMode === 'prototype' ? (
          <>
            <AppRail />
            <ContextSidebar />
            <div className="relative flex-1 min-w-0 h-full overflow-hidden flex flex-col">
              <main className="flex-1 min-w-0 h-full overflow-hidden">
                <Suspense fallback={<ModuleLoadingFallback />}>
                  {activeModule === 'home' && <HomeModule />}
                  {activeModule === 'agents' && <AgentsModule />}
                  {activeModule === 'chat' && <ChatModule />}
                  {activeModule === 'calendar' && <CalendarModule />}
                  {activeModule === 'meetings' && <MeetingsModule />}
                  {activeModule === 'workspace' && <WorkspaceModule />}
                  {activeModule === 'tasks' && <TasksModule />}
                  {activeModule === 'approvals' && <ApprovalsModule />}
                  {activeModule === 'contacts' && <ContactsModule />}
                  {activeModule === 'mail' && <MailModule />}
                  {activeModule === 'admin' && canAccessAdminConsole(currentUser) && <AdminModule />}
                </Suspense>
              </main>
              <CopilotDrawer dockLayer="bottom" />
            </div>
          </>
        ) : (
          <div className="relative flex-1 min-w-0 h-full overflow-hidden flex flex-col">
            <Suspense fallback={<ModuleLoadingFallback />}>
              <DocsViewerModule />
            </Suspense>
            <CopilotDrawer dockLayer="bottom" />
          </div>
        )}

        <CopilotDrawer dockLayer="right" />
      </div>

      <CommandPalette />
      <GuestShareModal />
      <BaseTemplateModal />
      <ProjectDialog />
      <AgentDialog />
      <WatermarkOverlay />
      <Toaster
        position="bottom-right"
        theme={darkMode ? 'dark' : 'light'}
        richColors
        closeButton
      />
    </div>
  );
};

export function App() {
  return (
    <AchillesProvider>
      <TooltipProvider delay={350} closeDelay={80}>
        <AchillesShell />
      </TooltipProvider>
    </AchillesProvider>
  );
}

export default App;
