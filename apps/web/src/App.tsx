import React from 'react';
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
import { AdminModule } from './modules/admin/AdminModule';
import { AgentsModule } from './modules/agents/AgentsModule';
import { ApprovalsModule } from './modules/approvals/ApprovalsModule';
import { CalendarModule } from './modules/calendar/CalendarModule';
import { ChatModule } from './modules/chat/ChatModule';
import { ContactsModule } from './modules/contacts/ContactsModule';
import { DocsViewerModule } from './modules/docs-viewer/DocsViewerModule';
import { HomeModule } from './modules/home/HomeModule';
import { MailModule } from './modules/mail/MailModule';
import { MeetingsModule } from './modules/meetings/MeetingsModule';
import { TasksModule } from './modules/tasks/TasksModule';
import { WorkspaceModule } from './modules/workspace/WorkspaceModule';
import { TooltipProvider } from './components/ui/tooltip';
import { canAccessAdminConsole } from './lib/permissions';
import { AchillesProvider, useAchilles } from './store/AchillesContext';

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
              </main>
              <CopilotDrawer dockLayer="bottom" />
            </div>
          </>
        ) : (
          <div className="relative flex-1 min-w-0 h-full overflow-hidden flex flex-col">
            <DocsViewerModule />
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
