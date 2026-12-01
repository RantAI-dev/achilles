import React from 'react';
import {
  BookOpen,
  Layers,
  PanelLeft,
  Search,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { ModuleId } from '../../types/achilles';
import { Button } from '../ui/button';

const MODULE_TITLES: Record<ModuleId, string> = {
  home: 'Home',
  chat: 'Messenger',
  mail: 'Mail',
  calendar: 'Calendar',
  meetings: 'Meetings',
  workspace: 'Workspace',
  tasks: 'Tasks',
  approvals: 'Approvals',
  contacts: 'Contacts',
  admin: 'Admin',
};

export const TopBar: React.FC = () => {
  const {
    appMode,
    setAppMode,
    activeModule,
    sidebarOpen,
    setSidebarOpen,
    copilotOpen,
    setCopilotOpen,
    triggerCopilotFocus,
    setSearchOpen,
    watermarkEnabled,
  } = useAchilles();

  const isHomeInlineCopilot = appMode === 'prototype' && activeModule === 'home';

  return (
    <header className="h-14 shrink-0 border-b border-border bg-background/95 backdrop-blur-md px-4 flex items-center justify-between gap-3 z-30">
      {/* Left: Sidebar Toggle (non-Home prototype only) + Brand & Module Breadcrumb */}
      <div className="flex items-center gap-2.5 min-w-0">
        {appMode === 'prototype' && activeModule !== 'home' && (
          <Button
            variant="ghost"
            size="iconSm"
            onClick={() => setSidebarOpen(!sidebarOpen)}
            title={sidebarOpen ? 'Hide module panel' : 'Show module panel'}
            aria-label={sidebarOpen ? 'Hide module panel' : 'Show module panel'}
          >
            <PanelLeft className="h-4 w-4" />
          </Button>
        )}

        <div className="flex items-center gap-2.5 min-w-0">
          <div className="h-7 w-7 rounded-md bg-[#050a30] text-white dark:bg-primary dark:text-primary-foreground flex items-center justify-center font-bold text-sm tracking-tight shrink-0">
            A
          </div>
          <div className="flex items-center gap-2 min-w-0">
            <span className="font-semibold text-[15px] tracking-[-0.015em] text-foreground">
              Achilles
            </span>
            <span className="text-muted-foreground/50 text-sm select-none">/</span>
            <span className="text-sm font-medium text-muted-foreground truncate">
              {appMode === 'prototype' ? MODULE_TITLES[activeModule] : 'Requirements & Architecture'}
            </span>
          </div>
        </div>

        {watermarkEnabled && (
          <span className="hidden xl:inline-flex items-center gap-1 rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
            <ShieldCheck className="h-3.5 w-3.5" />
            Watermark Active
          </span>
        )}
      </div>

      {/* Center: Monochrome Segmented Mode Switcher */}
      <div className="flex items-center rounded-lg border border-border bg-muted/70 p-0.5">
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

      {/* Right: Compact Search (docs mode only) & Restrained Copilot Trigger (Cmd+J) */}
      <div className="flex items-center gap-2">
        {appMode === 'docs' && (
          <button
            type="button"
            onClick={() => setSearchOpen(true)}
            className="h-9 rounded-lg border border-border bg-muted/40 hover:bg-muted/70 px-2.5 flex items-center gap-2 text-sm text-muted-foreground transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer"
            title="Search workspace & docs (⌘K)"
          >
            <Search className="h-4 w-4 shrink-0" />
            <span className="hidden sm:inline">Search</span>
            <kbd className="hidden sm:inline-flex items-center rounded border border-border bg-background/80 px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground shrink-0">
              ⌘K
            </kbd>
          </button>
        )}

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
          title={isHomeInlineCopilot ? 'Focus Copilot (Cmd+J)' : 'Toggle Achilles Copilot Drawer (Cmd+J)'}
        >
          <Sparkles className="h-4 w-4" />
          <span>Copilot</span>
          <kbd className="hidden sm:inline-flex items-center rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground">
            ⌘J
          </kbd>
        </button>
      </div>
    </header>
  );
};
