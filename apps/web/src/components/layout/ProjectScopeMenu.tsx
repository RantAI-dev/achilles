import React, { useMemo, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Check, ChevronDown, FolderKanban, Lock, Plus, Settings, X } from 'lucide-react';
import { canManageProject, canViewProject } from '../../lib/permissions';
import { useAchilles } from '../../store/AchillesContext';
import type { ModuleId } from '../../types/achilles';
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

export const ProjectScopeMenu: React.FC = () => {
  const {
    activeModule,
    currentUser,
    teams,
    projects,
    activeProjectScope,
    setActiveProjectScope,
    openCreateProjectDialog,
    openEditProjectDialog,
  } = useAchilles();
  const [scopePopoverOpen, setScopePopoverOpen] = useState(false);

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

  return (
    <Popover.Root open={scopePopoverOpen} onOpenChange={setScopePopoverOpen}>
      <div
        className={`inline-flex items-center h-9 rounded-lg border transition-[background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] shrink-0 ${
          scopedProject
            ? isScopeAppliedModule
              ? 'border-primary/35 bg-primary/[0.06] text-foreground'
              : 'border-border bg-muted/45 text-muted-foreground'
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
  );
};
