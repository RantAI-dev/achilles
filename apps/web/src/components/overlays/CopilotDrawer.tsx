import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { ArrowUp, History, Lock, Sparkles, SquarePen, Trash2, X } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useAchilles } from '../../store/AchillesContext';
import { useIsPhone } from '../../lib/phone';
import { usePhoneBack } from '../../lib/usePhoneBack';
import { canViewCopilotSession, canViewProject } from '../../lib/permissions';
import { useRecentWorkspaceAssets } from '../../api/queries/useRecentWorkspaceAssets';
import { Tooltip } from '../ui/tooltip';
import { SidePanelDock } from '../layout/SidePanelDock';
import { CopilotMessageList } from './CopilotMessageList';
import { useCopilotWorkCommands } from '../../modules/tasks/workCommands/useCopilotWorkCommands';

const iconBtnClass =
  'size-8 rounded-lg text-fg-2 hover:bg-hover hover:text-foreground inline-flex items-center justify-center transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.97] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** Copilot docked as the right inset panel, or a full-height sheet on a phone. */
export const CopilotDrawer: React.FC = () => {
  const {
    appMode,
    activeModule,
    currentUser,
    teams,
    projects,
    activeProjectScope,
    copilotOpen,
    setCopilotOpen,
    copilotSessions,
    activeCopilotSessionId,
    selectCopilotSession,
    startNewCopilotSession,
    deleteCopilotSession,
    copilotMessages,
    sendCopilotPrompt,
    confirmCopilotAction,
    dismissCopilotAction,
    navigateToEntity,
  } = useAchilles();
  const { canAccess } = useAccess();
  const workCommands = useCopilotWorkCommands('drawer');

  const [input, setInput] = useState('');
  const expandedInputRef = useRef<HTMLInputElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const scopedProject = useMemo(
    () =>
      activeProjectScope
        ? projects.find(
            (p) =>
              p.id === activeProjectScope &&
              p.status !== 'archived' &&
              canViewProject(currentUser, p, teams)
          ) ?? null
        : null,
    [activeProjectScope, projects, currentUser, teams]
  );

  const scopedSessions = useMemo(
    () =>
      copilotSessions.filter(
        (s) =>
          canViewCopilotSession(currentUser, s) &&
          (s.projectId ?? null) === (scopedProject?.id ?? null)
      ),
    [copilotSessions, currentUser, scopedProject?.id]
  );

  const activeSession =
    scopedSessions.find((s) => s.id === activeCopilotSessionId) ?? scopedSessions[0];

  // The workspace quick prompts name the first sheet and doc the server lists (newest
  // first). The drawer is always mounted in the shell, so the read runs only while the
  // drawer is open on the Workspace module, where those prompts are shown.
  const recentFiles = useRecentWorkspaceAssets(
    { kind: ['sheet', 'doc'] },
    { enabled: copilotOpen && activeModule === 'workspace' }
  );
  const firstViewableSheet = recentFiles.assets.find((a) => a.kind === 'sheet');
  const firstViewableDoc = recentFiles.assets.find((a) => a.kind === 'doc');

  const isPhone = useIsPhone();
  usePhoneBack(isPhone && copilotOpen, () => setCopilotOpen(false));

  // Home shows Copilot inline only when Home itself is reachable; otherwise the drawer stands in.
  // A phone has no inline Copilot on Home: the sheet opens there like anywhere else.
  const homeIsVisible = activeModule === 'home' && canAccess('home');
  const isHomeInline = !isPhone && appMode === 'prototype' && homeIsVisible;

  useEffect(() => {
    if (copilotOpen && !isHomeInline) {
      requestAnimationFrame(() => {
        expandedInputRef.current?.focus();
      });
    }
  }, [copilotOpen, activeCopilotSessionId, appMode, activeModule, isHomeInline]);

  useEffect(() => {
    if (copilotOpen && !isHomeInline) {
      const reducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      messagesEndRef.current?.scrollIntoView({
        behavior: reducedMotion ? 'auto' : 'smooth',
        block: 'end',
      });
    }
  }, [copilotMessages.length, copilotOpen, appMode, activeModule, isHomeInline]);

  if (!canAccess('copilot')) {
    return null;
  }

  if (isHomeInline) {
    return null;
  }

  const quickPrompts =
    currentUser.orgRole === 'guest'
      ? activeModule === 'chat'
        ? ['Summarize my shared channels & next actions', 'Schedule a 45m sync with project contacts']
        : ['Give me today’s workspace brief', 'Schedule a 45m sync with project contacts']
      : activeModule === 'chat'
        ? ['Summarize #product & extract tasks', 'Find a 45m slot with my teammates']
        : activeModule === 'workspace'
          ? [
              firstViewableSheet
                ? `Explain ${firstViewableSheet.title} formula`
                : 'Summarize my top workspace updates',
              firstViewableDoc
                ? `Summarize ${firstViewableDoc.title}`
                : 'List open blockers across my projects',
            ]
          : [
              'Give me today’s workspace brief',
              scopedProject
                ? `Schedule a 45m ${scopedProject.name} sync`
                : 'Schedule a 45m team sync',
            ];

  const sendPrompt = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const sent = workCommands.submit(trimmed);
    const sendNormal = () => {
      if (!copilotOpen) setCopilotOpen(true);
      sendCopilotPrompt(trimmed);
    };
    if (typeof sent === 'boolean') {
      if (!sent) sendNormal();
      return;
    }
    void sent.then((handled) => {
      if (!handled) sendNormal();
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim()) return;
    sendPrompt(input);
    setInput('');
  };

  const renderProjectScopePill = (side: 'top' | 'bottom' = 'bottom') => {
    if (!scopedProject) return null;
    return (
      <Tooltip
        content={scopedProject.description || 'Active project scope'}
        side={side === 'top' ? 'top' : 'bottom'}
      >
        <span className="inline-flex h-5 items-center gap-1.5 rounded-full bg-muted px-2 text-[11px] font-medium text-foreground max-w-[110px] shrink-0">
          <span
            className="h-1.5 w-1.5 rounded-full shrink-0"
            style={{ backgroundColor: scopedProject.color }}
          />
          <span className="truncate">{scopedProject.name}</span>
        </span>
      </Tooltip>
    );
  };

  const renderHistoryMenu = (side: 'top' | 'bottom' = 'bottom') => (
    <Menu.Root>
      <Tooltip content="Chat history" side={side === 'top' ? 'top' : 'bottom'}>
        <Menu.Trigger
          aria-label="Chat history"
          className={iconBtnClass}
        >
          <History className="h-4 w-4" />
        </Menu.Trigger>
      </Tooltip>
      <Menu.Portal>
        <Menu.Positioner side={side} sideOffset={8} align="end" className="z-50">
          <Menu.Popup className="w-72 rounded-[10px] bg-popover text-popover-foreground shadow-[0_0_0_1px_var(--border),0_16px_40px_-12px_rgb(16_24_40/0.28)] p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            <p className="px-2 pt-1.5 pb-1 text-xs font-medium text-fg-3">Recent chats</p>
            <div className="max-h-60 overflow-y-auto space-y-0.5">
              {scopedSessions.length === 0 ? (
                <p className="px-2.5 py-3 text-xs text-muted-foreground text-center">
                  {scopedProject
                    ? `No chats in ${scopedProject.name} yet.`
                    : 'No chats yet.'}
                </p>
              ) : (
                scopedSessions.map((session) => {
                  const isActive = session.id === activeSession?.id;
                  return (
                    <div
                      key={session.id}
                      className={`group flex items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 transition-colors ${
                        isActive ? 'bg-brand-soft' : 'hover:bg-hover'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => selectCopilotSession(session.id)}
                        className="flex-1 min-w-0 text-left flex items-center gap-2 cursor-pointer"
                      >
                        <div className="min-w-0 flex-1">
                          <p
                            className={`text-[13.5px] font-medium truncate ${
                              isActive ? 'text-brand-text' : 'text-foreground'
                            }`}
                          >
                            {session.title}
                          </p>
                          <p className="text-xs text-fg-3 tabular-nums">
                            {session.updatedAt}
                          </p>
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          deleteCopilotSession(session.id);
                        }}
                        aria-label={`Delete ${session.title}`}
                        title="Delete chat"
                        className="p-1.5 rounded-md text-muted-foreground opacity-0 group-hover:opacity-100 focus-within:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 hover:bg-background hover:text-destructive transition-[opacity,color,background-color] duration-150 cursor-pointer shrink-0"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );

  const renderMessages = () => (
    <div className="flex-1 min-h-0 overflow-y-auto scroll-fade-y px-4 pt-1 pb-4">
      {copilotMessages.length === 0 && workCommands.entries.length === 0 ? (
        <div className="py-6 text-center space-y-3">
          <div className="mx-auto h-10 w-10 rounded-xl bg-ai-soft text-ai flex items-center justify-center">
            <Sparkles className="h-4 w-4" />
          </div>
          <div>
            <p className="text-sm font-medium text-foreground">
              {scopedProject ? `Copilot · ${scopedProject.name}` : 'How can Copilot help?'}
            </p>
            <p className="text-[13px] text-fg-3 mt-0.5">
              {scopedProject
                ? 'Focused on files and tasks linked to this project.'
                : 'Ask about docs, messages, budgets, or scheduling.'}
            </p>
          </div>
          <div className="flex flex-wrap justify-center gap-1.5 pt-1">
            {quickPrompts.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => sendPrompt(p)}
                className="h-8 rounded-lg bg-muted px-3 text-[13px] font-medium text-foreground hover:bg-brand-soft hover:text-brand-text transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.97] cursor-pointer"
              >
                {p}
              </button>
            ))}
          </div>
          <div ref={messagesEndRef} />
        </div>
      ) : (
        <CopilotMessageList
          messages={copilotMessages}
          onConfirmAction={confirmCopilotAction}
          onDismissAction={dismissCopilotAction}
          onNavigate={(module, entityId) => {
            // The sheet covers the page the source opens on.
            if (isPhone) setCopilotOpen(false);
            navigateToEntity(module, entityId);
          }}
          variant="drawer"
          scrollEndRef={messagesEndRef}
          workCommands={workCommands}
        />
      )}
    </div>
  );

  return (
    <SidePanelDock
      open={copilotOpen}
      onClose={() => setCopilotOpen(false)}
      label="Copilot"
      storageKey="achilles.copilotPanelWidth"
    >
      <div className="h-14 pl-4 pr-2 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Sparkles className="h-4 w-4 text-ai shrink-0" />
          <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-foreground shrink-0">Copilot</h2>
          {renderProjectScopePill('bottom')}
          {activeSession && (
            <span className="text-[13px] text-fg-3 truncate" title={activeSession.title}>
              {activeSession.title}
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {renderHistoryMenu('bottom')}
          <Tooltip content="New chat" side="bottom">
            <button
              type="button"
              onClick={startNewCopilotSession}
              aria-label="New chat"
              className={iconBtnClass}
            >
              <SquarePen className="h-4 w-4" />
            </button>
          </Tooltip>
          {/* On a phone the panel is a sheet with no divider to click, so it needs its own close. */}
          <button type="button" onClick={() => setCopilotOpen(false)} aria-label="Close Copilot" className={`${iconBtnClass} md:hidden`}>
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {renderMessages()}

      <form
        onSubmit={handleSubmit}
        className="shrink-0 mx-3 mb-3 rounded-[14px] bg-background shadow-[inset_0_0_0_1px_var(--border)] transition-shadow duration-150 focus-within:shadow-[inset_0_0_0_1px_var(--ring),0_0_0_3px_var(--brand-soft)]"
      >
        <input
          ref={expandedInputRef}
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          aria-label="Ask Copilot"
          placeholder={scopedProject ? `Ask Copilot in ${scopedProject.name}…` : 'Ask Copilot, or tell it what to do…'}
          className="block w-full h-11 bg-transparent px-3 text-sm text-foreground placeholder:text-fg-3 focus:outline-none"
        />
        <div className="flex items-center justify-between gap-2 px-1.5 pb-1.5">
          <span className="inline-flex items-center gap-1.5 h-7 px-1.5 text-[12.5px] text-fg-3 truncate">
            <Lock className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{scopedProject ? scopedProject.name : 'All projects'}</span>
          </span>
          <button
            type="submit"
            disabled={!input.trim()}
            aria-label="Send prompt"
            className="size-8 rounded-lg bg-primary text-primary-foreground inline-flex items-center justify-center transition-[transform,opacity,background-color] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] hover:bg-primary-hover active:scale-[0.94] disabled:opacity-35 disabled:pointer-events-none cursor-pointer shrink-0"
          >
            <ArrowUp className="h-4 w-4" />
          </button>
        </div>
      </form>
    </SidePanelDock>
  );
};
