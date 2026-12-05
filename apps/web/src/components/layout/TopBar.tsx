import React, { useMemo } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Layers,
  PanelLeft,
  Search,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { ADMIN_TABS } from '../../api/access';
import {
  useAchilles,
  type AdminTab,
  type ContactsTab,
} from '../../store/AchillesContext';
import { canViewSpace } from '../../lib/permissions';
import type { DriveSection, ModuleId } from '../../types/achilles';
import { Button } from '../ui/button';
import { Tooltip } from '../ui/tooltip';
import { ProjectScopeMenu } from './ProjectScopeMenu';
import { TopBarNotificationCenter } from './TopBarNotificationCenter';
import { useShellModules } from './useShellModules';

const MODULE_TITLES: Record<ModuleId, string> = {
  home: 'Home',
  agents: 'Agents',
  chat: 'Chat',
  mail: 'Mail',
  calendar: 'Calendar',
  meetings: 'Meetings',
  workspace: 'Workspace',
  tasks: 'Tasks',
  approvals: 'Approvals',
  contacts: 'Contacts',
  admin: 'Admin',
};

const DRIVE_SECTION_LABELS: Record<DriveSection, string> = {
  all: 'All Files',
  starred: 'Starred',
  'my-drive': 'My Drive',
  'shared-with-me': 'Shared with Me',
  'shared-drives': 'Shared Drives',
  wiki: 'Spaces',
};

const ADMIN_TAB_LABELS: Record<AdminTab, string> = {
  dlp: 'Security & DLP',
  sso: 'SSO & Identity',
  ai_gov: 'AI Governance',
  audit: 'Audit Logs',
  teams: 'Teams & Spaces',
  users: 'Users', departments: 'Departments', groups: 'User Groups', chats: 'Chats',
};

const CONTACTS_TAB_LABELS: Record<ContactsTab, string> = {
  org: 'Organization',
  teams: 'Teams',
  groups: 'Groups',
  external: 'External',
  agents: 'AI Agents',
};

interface BreadcrumbItem {
  label: string;
  onClick?: () => void;
}

export const TopBar: React.FC = () => {
  const {
    appMode,
    setAppMode,
    docsTab,
    activeModule,
    setActiveModule,
    homeInConversation,
    setHomeInConversation,
    canGoBack,
    canGoForward,
    goBack,
    goForward,
    sidebarOpen,
    setSidebarOpen,
    copilotOpen,
    setCopilotOpen,
    triggerCopilotFocus,
    setSearchOpen,
    watermarkEnabled,
    organization,
    currentUser,
    assets,
    spaces,
    teams,
    activeAssetId,
    setActiveAssetId,
    selectedSpaceId,
    setSelectedSpaceId,
    driveSection,
    setDriveSection,
    taskScope,
    setTaskScope,
    activeProjectId,
    projects,
    setSelectedTaskId,
    adminTab,
    setAdminTab,
    contactsTab,
    setContactsTab,
    agents,
    activeAgentId,
    setActiveAgentId,
    activeAgentsView,
    setActiveAgentsView,
  } = useAchilles();
  const { canAccess } = useAccess();
  const shellModules = useShellModules();

  const canAccessDocs = canAccess('docs');
  const effectiveAppMode = appMode === 'docs' && canAccessDocs ? 'docs' : 'prototype';
  const activeModuleAccessible = shellModules.includes(activeModule);
  const firstAccessibleAdminTab = ADMIN_TABS.find((t) => canAccess(`admin.${t}`)) ?? null;
  const isHomeInlineCopilot = effectiveAppMode === 'prototype' && activeModule === 'home' && canAccess('home');

  const breadcrumbs = useMemo<BreadcrumbItem[]>(() => {
    if (effectiveAppMode === 'docs') {
      return [
        { label: 'Requirements & Architecture' },
        { label: docsTab === 'requirements' ? 'REQUIREMENTS.md' : 'ARCHITECTURE.md' },
      ];
    }

    if (shellModules.length === 0) {
      return [{ label: organization.name }];
    }

    if (!activeModuleAccessible) {
      return [];
    }

    if (activeModule === 'home') {
      if (homeInConversation) {
        return [
          { label: 'Home', onClick: () => setHomeInConversation(false) },
          { label: 'Copilot' },
        ];
      }
      return [{ label: 'Home' }];
    }

    if (activeModule === 'workspace') {
      const activeAsset = activeAssetId
        ? assets.find((a) => a.id === activeAssetId) ?? null
        : null;
      const activeSpace = selectedSpaceId
        ? spaces.find((s) => s.id === selectedSpaceId) ?? null
        : null;

      if (activeAsset) {
        const assetSpace = activeAsset.spaceId
          ? spaces.find((s) => s.id === activeAsset.spaceId) ?? null
          : null;
        const viewableAssetSpace =
          assetSpace && canViewSpace(currentUser, assetSpace, teams) ? assetSpace : null;

        const trail: BreadcrumbItem[] = [
          {
            label: 'Workspace',
            onClick: () => {
              setActiveAssetId(null);
              setSelectedSpaceId(null);
              setDriveSection('all');
            },
          },
        ];

        if (viewableAssetSpace) {
          trail.push({
            label: viewableAssetSpace.name,
            onClick: () => {
              setActiveAssetId(null);
              setSelectedSpaceId(viewableAssetSpace.id);
              setDriveSection('wiki');
            },
          });
        }

        trail.push({ label: activeAsset.title });
        return trail;
      }

      if (activeSpace) {
        return [
          {
            label: 'Workspace',
            onClick: () => {
              setSelectedSpaceId(null);
              setDriveSection('all');
            },
          },
          { label: activeSpace.name },
        ];
      }

      if (driveSection !== 'all') {
        return [
          {
            label: 'Workspace',
            onClick: () => setDriveSection('all'),
          },
          { label: DRIVE_SECTION_LABELS[driveSection] },
        ];
      }

      return [{ label: 'Workspace' }];
    }

    if (activeModule === 'tasks') {
      const resetToMyTasks = () => {
        setTaskScope('my');
        setSelectedTaskId(null);
      };

      if (taskScope === 'project') {
        const activeProject = projects.find((p) => p.id === activeProjectId);
        if (activeProject) {
          return [
            { label: 'Tasks', onClick: resetToMyTasks },
            { label: activeProject.name },
          ];
        }
      }

      if (taskScope === 'triage') {
        return [
          { label: 'Tasks', onClick: resetToMyTasks },
          { label: 'Triage' },
        ];
      }

      if (taskScope === 'reported') {
        return [
          { label: 'Tasks', onClick: resetToMyTasks },
          { label: 'Reported by Me' },
        ];
      }

      return [{ label: 'Tasks' }];
    }

    if (activeModule === 'agents') {
      const resetAgents = () => {
        setActiveAgentId(null);
        setActiveAgentsView('directory');
      };
      if (activeAgentId) {
        const ag = agents.find((a) => a.id === activeAgentId);
        if (ag) {
          return [
            { label: 'Agents', onClick: resetAgents },
            { label: ag.name },
          ];
        }
      }
      if (activeAgentsView === 'audit') {
        return [
          { label: 'Agents', onClick: resetAgents },
          { label: 'Activity' },
        ];
      }
      if (activeAgentsView === 'my-agents') {
        return [
          { label: 'Agents', onClick: resetAgents },
          { label: 'My Personal' },
        ];
      }
      if (activeAgentsView === 'team-org') {
        return [
          { label: 'Agents', onClick: resetAgents },
          { label: 'Team & Org' },
        ];
      }
      return [{ label: 'Agents' }];
    }

    if (activeModule === 'admin') {
      if (firstAccessibleAdminTab === null) {
        return [{ label: 'Admin' }];
      }
      const displayedTab = canAccess(`admin.${adminTab}`) ? adminTab : firstAccessibleAdminTab;
      return [
        { label: 'Admin', onClick: () => setAdminTab(firstAccessibleAdminTab) },
        { label: ADMIN_TAB_LABELS[displayedTab] },
      ];
    }

    if (activeModule === 'contacts') {
      const isGuest = currentUser.orgRole === 'guest';
      const effectiveTab: ContactsTab =
        (isGuest && (contactsTab === 'teams' || contactsTab === 'external' || contactsTab === 'groups')) ||
        (contactsTab === 'groups' && !canAccess('contacts.groups')) ||
        (contactsTab === 'agents' && !canAccess('agents'))
          ? 'org'
          : contactsTab;
      const tabLabel = isGuest && effectiveTab === 'org' ? 'Collaborators' : CONTACTS_TAB_LABELS[effectiveTab];
      return [{ label: 'Contacts', onClick: () => setContactsTab('org') }, { label: tabLabel }];
    }

    return [{ label: MODULE_TITLES[activeModule] }];
  }, [
    effectiveAppMode,
    shellModules.length,
    organization.name,
    activeModuleAccessible,
    docsTab,
    activeModule,
    homeInConversation,
    setHomeInConversation,
    activeAssetId,
    assets,
    selectedSpaceId,
    spaces,
    currentUser,
    teams,
    setActiveAssetId,
    setSelectedSpaceId,
    driveSection,
    setDriveSection,
    taskScope,
    setTaskScope,
    activeProjectId,
    projects,
    setSelectedTaskId,
    adminTab,
    setAdminTab,
    firstAccessibleAdminTab,
    canAccess,
    contactsTab,
    setContactsTab,
    agents,
    activeAgentId,
    setActiveAgentId,
    activeAgentsView,
    setActiveAgentsView,
  ]);

  return (
    <header className="h-14 shrink-0 border-b border-border bg-background/95 backdrop-blur-md px-4 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] max-sm:grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 z-30">
      {/* Left: Logo + Global Back/Forward + Contextual Sidebar Toggle + Dynamic Clickable Breadcrumbs */}
      <div className="min-w-0 flex items-center gap-2">
        <Tooltip content="Achilles Home" side="bottom">
          <button
            type="button"
            onClick={() => {
              if (shellModules.length === 0) return;
              setAppMode('prototype');
              if (shellModules.includes('home')) {
                setActiveModule('home');
                setHomeInConversation(false);
              } else {
                setActiveModule(shellModules[0]);
              }
            }}
            aria-label="Achilles Home"
            className="h-7 w-7 rounded-md bg-[#050a30] text-white dark:bg-primary dark:text-primary-foreground flex items-center justify-center font-bold text-sm tracking-tight shrink-0 transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:opacity-90 active:scale-[0.95] cursor-pointer"
          >
            A
          </button>
        </Tooltip>

        {/* Global Back / Forward History Pair */}
        <div
          role="group"
          aria-label="Navigation history"
          className="inline-flex items-center gap-0.5 rounded-md border border-border bg-muted/50 p-0.5 shrink-0"
        >
          <Tooltip content="Back" shortcut="Alt+←" side="bottom" disabled={!canGoBack}>
            <button
              type="button"
              onClick={goBack}
              disabled={!canGoBack}
              aria-label="Back"
              className={`size-6 rounded-[5px] inline-flex items-center justify-center text-muted-foreground transition-[transform,background-color,color,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                canGoBack
                  ? 'hover:bg-background hover:text-foreground active:scale-[0.95] cursor-pointer'
                  : 'opacity-35 pointer-events-none'
              }`}
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
          <Tooltip content="Forward" shortcut="Alt+→" side="bottom" disabled={!canGoForward}>
            <button
              type="button"
              onClick={goForward}
              disabled={!canGoForward}
              aria-label="Forward"
              className={`size-6 rounded-[5px] inline-flex items-center justify-center text-muted-foreground transition-[transform,background-color,color,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                canGoForward
                  ? 'hover:bg-background hover:text-foreground active:scale-[0.95] cursor-pointer'
                  : 'opacity-35 pointer-events-none'
              }`}
            >
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>

        {effectiveAppMode === 'prototype' && activeModuleAccessible && activeModule !== 'home' && (
          <Tooltip content={sidebarOpen ? 'Hide module panel' : 'Show module panel'} side="bottom">
            <Button
              variant="ghost"
              size="iconSm"
              onClick={() => setSidebarOpen(!sidebarOpen)}
              aria-label={sidebarOpen ? 'Hide module panel' : 'Show module panel'}
              className="shrink-0"
            >
              <PanelLeft className="h-4 w-4" />
            </Button>
          </Tooltip>
        )}

        {/* Dynamic Clickable Breadcrumbs */}
        <nav aria-label="Breadcrumb" className="min-w-0 flex items-center gap-1 overflow-hidden">
          {breadcrumbs.map((crumb, idx) => {
            const isLeaf = idx === breadcrumbs.length - 1;
            return (
              <React.Fragment key={`${crumb.label}-${idx}`}>
                {idx > 0 && (
                  <span
                    aria-hidden="true"
                    className="text-muted-foreground/45 select-none shrink-0 text-xs sm:text-sm"
                  >
                    /
                  </span>
                )}
                {isLeaf ? (
                  <span
                    title={crumb.label}
                    className="px-1 text-xs sm:text-sm font-semibold text-foreground shrink-0"
                  >
                    {crumb.label}
                  </span>
                ) : crumb.onClick ? (
                  <button
                    type="button"
                    onClick={crumb.onClick}
                    title={crumb.label}
                    className="px-1.5 py-1 rounded-md text-xs sm:text-sm font-medium text-muted-foreground hover:bg-accent hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] truncate min-w-0 max-w-[120px] xl:max-w-[160px] cursor-pointer"
                  >
                    {crumb.label}
                  </button>
                ) : (
                  <span
                    title={crumb.label}
                    className="px-1.5 py-1 text-xs sm:text-sm font-medium text-muted-foreground truncate min-w-0 max-w-[140px] xl:max-w-[200px]"
                  >
                    {crumb.label}
                  </span>
                )}
              </React.Fragment>
            );
          })}
        </nav>

        {watermarkEnabled && canAccess('dlp') && (
          <span className="hidden xl:inline-flex items-center gap-1 rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300 shrink-0">
            <ShieldCheck className="h-3.5 w-3.5" />
            Watermark Active
          </span>
        )}
      </div>

      {/* Center: Monochrome Segmented Mode Switcher */}
      {canAccessDocs ? (
        <div className="shrink-0 flex items-center rounded-lg border border-border bg-muted/70 p-0.5">
          <button
            type="button"
            onClick={() => setAppMode('prototype')}
            aria-label="Live Prototype"
            title="Live Prototype"
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2 sm:px-3.5 py-1.5 text-sm font-medium transition-[background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer ${
              effectiveAppMode === 'prototype'
                ? 'bg-background text-foreground shadow-2xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <Layers className="h-4 w-4" />
            {/* Below sm the switcher is icon-only, so it fits beside the breadcrumb. */}
            <span className="hidden sm:inline">Live Prototype</span>
          </button>
          <button
            type="button"
            onClick={() => setAppMode('docs')}
            aria-label="Requirements & Architecture"
            title="Requirements & Architecture"
            className={`inline-flex items-center gap-1.5 rounded-md px-2 sm:px-3.5 py-1.5 text-sm font-medium transition-[background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer ${
              effectiveAppMode === 'docs'
                ? 'bg-background text-foreground shadow-2xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <BookOpen className="h-4 w-4" />
            <span className="hidden sm:inline">Requirements &amp; Architecture</span>
          </button>
        </div>
      ) : (
        <div />
      )}

      {/* Right: Project Scope Switcher (prototype mode), Compact Search (docs mode) & Copilot Trigger (Cmd+J) */}
      <div className="min-w-0 flex items-center justify-end gap-2">
        {effectiveAppMode === 'prototype' && canAccess('tasks') && <ProjectScopeMenu />}

        {effectiveAppMode === 'docs' && canAccess('search') && (
          <Tooltip content="Search workspace & docs" shortcut="⌘K" side="bottom">
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className="h-9 rounded-lg border border-border bg-muted/40 hover:bg-muted/70 px-2.5 flex items-center gap-2 text-sm text-muted-foreground transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer"
            >
              <Search className="h-4 w-4 shrink-0" />
              <span className="hidden sm:inline">Search</span>
              <kbd className="hidden sm:inline-flex items-center rounded border border-border bg-background/80 px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground shrink-0">
                ⌘K
              </kbd>
            </button>
          </Tooltip>
        )}

        {canAccess('notifications') && <TopBarNotificationCenter />}

        {canAccess('copilot') && (
          <Tooltip
            content={isHomeInlineCopilot ? 'Focus Copilot' : 'Toggle Achilles Copilot Drawer'}
            shortcut="⌘J"
            side="bottom"
          >
            <button
              type="button"
              aria-label="Copilot"
              onClick={() => {
                if (isHomeInlineCopilot) {
                  setCopilotOpen(false);
                  triggerCopilotFocus();
                } else {
                  setCopilotOpen(!copilotOpen);
                }
              }}
              className={`h-9 inline-flex items-center gap-1.5 rounded-lg px-3 text-sm font-medium border transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer ${
                copilotOpen && !isHomeInlineCopilot
                  ? 'border-primary/35 bg-primary/10 text-primary'
                  : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              <Sparkles className="h-4 w-4" />
              <span className="hidden sm:inline">Copilot</span>
              <kbd className="hidden sm:inline-flex items-center rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground">
                ⌘J
              </kbd>
            </button>
          </Tooltip>
        )}
      </div>
    </header>
  );
};
