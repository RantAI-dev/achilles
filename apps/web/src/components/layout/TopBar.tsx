import React from 'react';
import { Search, ShieldCheck, Sparkles } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useAchilles } from '../../store/AchillesContext';
import { Tooltip } from '../ui/tooltip';
import { MODULE_TITLES, ProjectScopeMenu } from './ProjectScopeMenu';
import { TopBarNotificationCenter } from './TopBarNotificationCenter';
import { useShellModules } from './useShellModules';

const ICON_BUTTON =
  'h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-lg text-fg-2 transition-[background-color,color,transform,opacity] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] hover:bg-canvas-hover hover:text-foreground active:scale-[0.97] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35 disabled:pointer-events-none';

/**
 * The 48 px bar on the canvas. Left: the breadcrumb, whose first crumb is the project scope (the
 * module-menu toggle is the rail mark; the browser owns back and forward). Right: ⌘K search as an icon,
 * notifications and the one Copilot entry.
 */
export const TopBar: React.FC = () => {
  const {
    appMode,
    activeModule,
    copilotOpen,
    setCopilotOpen,
    triggerCopilotFocus,
    setSearchOpen,
    watermarkEnabled,
  } = useAchilles();
  const { canAccess } = useAccess();
  const shellModules = useShellModules();

  const effectiveAppMode = appMode === 'docs' && canAccess('docs') ? 'docs' : 'prototype';
  const activeModuleAccessible = shellModules.includes(activeModule);
  const isHomeInlineCopilot = effectiveAppMode === 'prototype' && activeModule === 'home' && canAccess('home');
  const copilotPressed = copilotOpen && !isHomeInlineCopilot;

  return (
    <header className="h-12 shrink-0 bg-canvas pr-2 flex items-center justify-between gap-3 z-30">
      <div className="min-w-0 flex-1 flex items-center gap-1">
        {effectiveAppMode === 'prototype' && activeModuleAccessible && (
          <nav aria-label="Breadcrumb" className="min-w-0 flex items-center gap-0.5">
            {canAccess('tasks') && (
              <>
                <ProjectScopeMenu />
                <span aria-hidden="true" className="px-0.5 text-[13.5px] text-fg-3">
                  /
                </span>
              </>
            )}
            <span aria-current="page" className="px-1.5 truncate text-[13.5px] font-medium text-foreground">
              {MODULE_TITLES[activeModule]}
            </span>
          </nav>
        )}

        {watermarkEnabled && canAccess('dlp') && (
          <span className="hidden xl:inline-flex h-6 items-center gap-1 rounded-full bg-amber-500/12 px-2 ml-1 text-xs font-medium text-amber-800 dark:text-amber-300 shrink-0">
            <ShieldCheck className="h-3.5 w-3.5" />
            Watermark Active
          </span>
        )}
      </div>

      <div className="shrink-0 flex items-center justify-end gap-1">
        {canAccess('search') && (
          <Tooltip content="Search or jump to" shortcut="⌘K" side="bottom">
            <button type="button" onClick={() => setSearchOpen(true)} className={ICON_BUTTON}>
              <Search className="h-4 w-4" />
              <span className="sr-only">Search or jump to…</span>
            </button>
          </Tooltip>
        )}
        {canAccess('notifications') && <TopBarNotificationCenter />}
        {canAccess('copilot') && (
          <button
            type="button"
            aria-pressed={copilotPressed}
            onClick={() => {
              if (isHomeInlineCopilot) {
                setCopilotOpen(false);
                triggerCopilotFocus();
              } else {
                setCopilotOpen(!copilotOpen);
              }
            }}
            className={`ml-1 h-8 shrink-0 max-md:hidden inline-flex items-center justify-center gap-1.5 rounded-lg px-3 max-sm:px-0 max-sm:w-8 text-[13.5px] font-medium text-foreground transition-[background-color,box-shadow,transform] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.97] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              copilotPressed
                ? 'bg-ai-soft hover:bg-ai-soft'
                : 'hover:bg-canvas-hover'
            }`}
          >
            <Sparkles className="h-[15px] w-[15px] shrink-0 text-ai" />
            <span className="max-sm:sr-only">Copilot</span>
          </button>
        )}
      </div>
    </header>
  );
};
