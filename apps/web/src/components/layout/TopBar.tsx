import React, { useMemo, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  FolderKanban,
  Layers,
  Lock,
  PanelLeft,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import {
  useAchilles,
  type AdminTab,
  type ContactsTab,
} from '../../store/AchillesContext';
import { canManageProject, canViewProject, canViewSpace } from '../../lib/permissions';
import type { DriveSection, ModuleId } from '../../types/achilles';
import { Button } from '../ui/button';
import { Tooltip } from '../ui/tooltip';

const SCOPED_MODULES: ModuleId[] = ['home', 'workspace', 'tasks'];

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
    activeProjectScope,
    setActiveProjectScope,
    openCreateProjectDialog,
    openEditProjectDialog,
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

  const [scopePopoverOpen, setScopePopoverOpen] = useState(false);

  const isHomeInlineCopilot = appMode === 'prototype' && activeModule === 'home';
  const isScopeAppliedModule = SCOPED_MODULES.includes(activeModule);

  const viewableProjects = useMemo(
    () =>
      projects.filter(
        (p) => p.status !== 'archived' && canViewProject(currentUser, p, teams)
      ),
    [projects, currentUser, teams]
  );

  const scopedProject = useMemo(
    () =>
      activeProjectScope
        ? viewableProjects.find((p) => p.id === activeProjectScope) ?? null
        : null,
    [activeProjectScope, viewableProjects]
  );

  const breadcrumbs = useMemo<BreadcrumbItem[]>(() => {
    if (appMode === 'docs') {
      return [
        { label: 'Requirements & Architecture' },
        { label: docsTab === 'requirements' ? 'REQUIREMENTS.md' : 'ARCHITECTURE.md' },
      ];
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
      return [
        { label: 'Admin', onClick: () => setAdminTab('dlp') },
        { label: ADMIN_TAB_LABELS[adminTab] },
      ];
    }

    if (activeModule === 'contacts') {
      const tabLabel =
        contactsTab === 'agents'
          ? 'AI Agents'
          : currentUser.orgRole === 'guest'
            ? contactsTab === 'external'
              ? 'My Organization'
              : 'Collaborators'
            : CONTACTS_TAB_LABELS[contactsTab];
      return [
        { label: 'Contacts', onClick: () => setContactsTab('org') },
        { label: tabLabel },
      ];
    }

    return [{ label: MODULE_TITLES[activeModule] }];
  }, [
    appMode,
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
    contactsTab,
    setContactsTab,
    agents,
    activeAgentId,
    setActiveAgentId,
    activeAgentsView,
    setActiveAgentsView,
  ]);

  return (
    <header className="h-14 shrink-0 border-b border-border bg-background/95 backdrop-blur-md px-4 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 z-30">
      {/* Left: Logo + Global Back/Forward + Contextual Sidebar Toggle + Dynamic Clickable Breadcrumbs */}
      <div className="min-w-0 flex items-center gap-2">
        <Tooltip content="Achilles Home" side="bottom">
          <button
            type="button"
            onClick={() => {
              setAppMode('prototype');
              setActiveModule('home');
              setHomeInConversation(false);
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

        {appMode === 'prototype' && activeModule !== 'home' && (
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
                    className="px-1 text-xs sm:text-sm font-semibold text-foreground truncate max-w-[150px] xl:max-w-[220px]"
                  >
                    {crumb.label}
                  </span>
                ) : crumb.onClick ? (
                  <button
                    type="button"
                    onClick={crumb.onClick}
                    title={crumb.label}
                    className="px-1.5 py-1 rounded-md text-xs sm:text-sm font-medium text-muted-foreground hover:bg-accent hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] truncate max-w-[120px] xl:max-w-[160px] cursor-pointer"
                  >
                    {crumb.label}
                  </button>
                ) : (
                  <span
                    title={crumb.label}
                    className="px-1.5 py-1 text-xs sm:text-sm font-medium text-muted-foreground truncate max-w-[140px] xl:max-w-[200px]"
                  >
                    {crumb.label}
                  </span>
                )}
              </React.Fragment>
            );
          })}
        </nav>

        {watermarkEnabled && (
          <span className="hidden xl:inline-flex items-center gap-1 rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300 shrink-0">
            <ShieldCheck className="h-3.5 w-3.5" />
            Watermark Active
          </span>
        )}
      </div>

      {/* Center: Monochrome Segmented Mode Switcher */}
      <div className="shrink-0 flex items-center rounded-lg border border-border bg-muted/70 p-0.5">
        <button
          type="button"
          onClick={() => setAppMode('prototype')}
          className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-sm font-medium transition-[background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer ${
            appMode === 'prototype'
              ? 'bg-background text-foreground shadow-2xs'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          <Layers className="h-4 w-4" />
          <span>Live Prototype</span>
        </button>
        <button
          type="button"
          onClick={() => setAppMode('docs')}
          className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-sm font-medium transition-[background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer ${
            appMode === 'docs'
              ? 'bg-background text-foreground shadow-2xs'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          <BookOpen className="h-4 w-4" />
          <span>Requirements &amp; Architecture</span>
        </button>
      </div>

      {/* Right: Project Scope Switcher (prototype mode), Compact Search (docs mode) & Copilot Trigger (Cmd+J) */}
      <div className="min-w-0 flex items-center justify-end gap-2">
        {appMode === 'prototype' && (
          <Popover.Root open={scopePopoverOpen} onOpenChange={setScopePopoverOpen}>
            <div
              className={`inline-flex items-center h-9 rounded-lg border transition-[background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] shrink-0 ${
                scopedProject
                  ? isScopeAppliedModule
                    ? 'border-primary/35 bg-primary/[0.06] text-foreground'
                    : 'border-dashed border-border bg-muted/40 text-muted-foreground'
                  : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              <Tooltip
                content={
                  scopedProject && !isScopeAppliedModule
                    ? `Project scope filters Home, Workspace, Tasks, Copilot & Search (${MODULE_TITLES[activeModule]} stays unfiltered)`
                    : scopedProject
                      ? `Scoped to ${scopedProject.name} (${scopedProject.key}) — click to switch`
                      : 'Filter Home, Workspace, Tasks & Copilot by project'
                }
                side="bottom"
              >
                <Popover.Trigger
                  aria-label="Project scope"
                  className={`h-full inline-flex items-center gap-1.5 text-sm font-medium transition-[transform,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer min-w-0 ${
                    scopedProject ? 'pl-2.5 pr-1.5 rounded-l-lg' : 'px-2.5 rounded-lg'
                  }`}
                >
                  {scopedProject ? (
                    <>
                      <span
                        className="h-2 w-2 rounded-full shrink-0"
                        style={{ backgroundColor: scopedProject.color }}
                      />
                      <span className="truncate max-w-[120px] xl:max-w-[160px] text-xs sm:text-sm">
                        {scopedProject.name}
                      </span>
                      {scopedProject.visibility === 'private' && (
                        <Lock className="h-3 w-3 opacity-70 shrink-0" />
                      )}
                      <ChevronDown className="h-3.5 w-3.5 opacity-60 shrink-0" />
                    </>
                  ) : (
                    <>
                      <FolderKanban className="h-3.5 w-3.5 shrink-0 opacity-75" />
                      <span className="hidden md:inline text-xs sm:text-sm">All Projects</span>
                      <ChevronDown className="h-3.5 w-3.5 opacity-60 shrink-0" />
                    </>
                  )}
                </Popover.Trigger>
              </Tooltip>

              {scopedProject && (
                <Tooltip content="Clear project scope" side="bottom">
                  <button
                    type="button"
                    onClick={() => {
                      setActiveProjectScope(null);
                      setScopePopoverOpen(false);
                    }}
                    aria-label="Clear project scope"
                    className="h-full px-1.5 rounded-r-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent/70 border-l border-border/60 transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.95] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>
              )}
            </div>

            <Popover.Portal>
              <Popover.Positioner sideOffset={6} align="end" className="z-50">
                <Popover.Popup className="w-72 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-xl outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:scale-[0.96] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.96] data-[ending-style]:opacity-0">
                  <div className="px-2.5 py-1.5">
                    <p className="text-xs font-semibold text-foreground">Project Scope</p>
                    <p className="text-[11px] text-muted-foreground">
                      Filters Home, Workspace, Tasks, Copilot &amp; Search
                    </p>
                  </div>

                  <div className="my-1 border-t border-border" />

                  <button
                    type="button"
                    onClick={() => {
                      setActiveProjectScope(null);
                      setScopePopoverOpen(false);
                    }}
                    className={`w-full flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] cursor-pointer ${
                      activeProjectScope === null
                        ? 'bg-primary/10 text-primary font-medium'
                        : 'text-foreground hover:bg-accent'
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <FolderKanban className="h-3.5 w-3.5 opacity-75 shrink-0" />
                      <span className="truncate">All Projects</span>
                    </span>
                    {activeProjectScope === null && <Check className="h-3.5 w-3.5 shrink-0" />}
                  </button>

                  <div className="my-1 border-t border-border" />

                  <div className="max-h-60 overflow-y-auto space-y-0.5">
                    {viewableProjects.map((proj) => {
                      const isSelected = activeProjectScope === proj.id;
                      const canManage = canManageProject(currentUser, proj, teams);
                      return (
                        <div
                          key={proj.id}
                          className={`group flex items-center gap-1 rounded-lg px-1.5 py-1 transition-colors ${
                            isSelected ? 'bg-primary/10' : 'hover:bg-accent/70'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setActiveProjectScope(proj.id);
                              setScopePopoverOpen(false);
                            }}
                            className="flex-1 min-w-0 flex items-center justify-between gap-2 px-1 py-1 text-left cursor-pointer"
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <span
                                className="h-2.5 w-2.5 rounded-full shrink-0"
                                style={{ backgroundColor: proj.color }}
                              />
                              <span className="rounded border border-border/80 bg-muted/60 px-1 py-0.5 text-[10px] font-mono font-semibold text-muted-foreground shrink-0">
                                {proj.key}
                              </span>
                              <span
                                className={`text-sm truncate ${
                                  isSelected ? 'font-semibold text-primary' : 'font-medium text-foreground'
                                }`}
                              >
                                {proj.name}
                              </span>
                              {proj.visibility === 'private' && (
                                <Lock className="h-3 w-3 text-muted-foreground shrink-0" />
                              )}
                            </span>
                            {isSelected && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
                          </button>

                          {canManage && (
                            <Tooltip content="Edit project" side="right">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setScopePopoverOpen(false);
                                  openEditProjectDialog(proj.id);
                                }}
                                aria-label={`Edit ${proj.name}`}
                                className="p-1.5 rounded-md text-muted-foreground opacity-0 group-hover:opacity-100 focus-within:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-background hover:text-foreground transition-[opacity,color,background-color] duration-150 cursor-pointer shrink-0"
                              >
                                <Settings className="h-3.5 w-3.5" />
                              </button>
                            </Tooltip>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {currentUser.orgRole !== 'guest' && (
                    <>
                      <div className="my-1 border-t border-border" />

                      <button
                        type="button"
                        onClick={() => {
                          setScopePopoverOpen(false);
                          openCreateProjectDialog();
                        }}
                        className="w-full flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm font-medium text-primary hover:bg-accent transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] cursor-pointer"
                      >
                        <Plus className="h-4 w-4 shrink-0" />
                        <span>New Project</span>
                      </button>
                    </>
                  )}
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        )}

        {appMode === 'docs' && (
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

        <Tooltip
          content={isHomeInlineCopilot ? 'Focus Copilot' : 'Toggle Achilles Copilot Drawer'}
          shortcut="⌘J"
          side="bottom"
        >
          <button
            type="button"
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
            <span>Copilot</span>
            <kbd className="hidden sm:inline-flex items-center rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground">
              ⌘J
            </kbd>
          </button>
        </Tooltip>
      </div>
    </header>
  );
};
