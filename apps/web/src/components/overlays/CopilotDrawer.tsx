import React, { useEffect, useRef, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import {
  ArrowUp,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  History,
  PanelBottom,
  PanelRight,
  Plus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { Button } from '../ui/button';
import { Tooltip } from '../ui/tooltip';

const iconBtnClass =
  'size-8 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground inline-flex items-center justify-center transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer';

interface CopilotDrawerProps {
  dockLayer?: 'bottom' | 'right';
}

export const CopilotDrawer: React.FC<CopilotDrawerProps> = ({ dockLayer }) => {
  const {
    appMode,
    activeModule,
    copilotOpen,
    setCopilotOpen,
    copilotDockPosition,
    setCopilotDockPosition,
    copilotSessions,
    activeCopilotSessionId,
    selectCopilotSession,
    startNewCopilotSession,
    deleteCopilotSession,
    copilotMessages,
    sendCopilotPrompt,
    confirmCopilotAction,
    navigateToEntity,
  } = useAchilles();

  const [input, setInput] = useState('');
  const expandedInputRef = useRef<HTMLInputElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const activeSession =
    copilotSessions.find((s) => s.id === activeCopilotSessionId) ?? copilotSessions[0];

  useEffect(() => {
    if (copilotOpen) {
      requestAnimationFrame(() => {
        expandedInputRef.current?.focus();
      });
    }
  }, [copilotOpen, copilotDockPosition, activeCopilotSessionId]);

  useEffect(() => {
    if (copilotOpen) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [copilotMessages.length, copilotOpen]);

  if (dockLayer && dockLayer !== copilotDockPosition) {
    return null;
  }

  if (appMode !== 'prototype' && !copilotOpen) {
    return null;
  }

  const quickPrompts =
    activeModule === 'chat'
      ? ['Summarize #product & extract tasks', 'Find a 45m slot with Jordan, Maya & Chris']
      : activeModule === 'workspace'
        ? ['Explain Q4 Marketing Budget formula', 'Summarize Q4 Product Launch Plan']
        : ['Give me today’s workspace brief', 'Schedule a 45m Q4 Launch & Budget sync'];

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim()) return;
    if (!copilotOpen) setCopilotOpen(true);
    sendCopilotPrompt(input);
    setInput('');
  };

  const renderHistoryMenu = (side: 'top' | 'bottom' = 'bottom') => (
    <Menu.Root>
      <Tooltip content="Chat history" side={side === 'top' ? 'top' : 'bottom'}>
        <Menu.Trigger
          aria-label="Copilot chat history"
          className={iconBtnClass}
        >
          <History className="h-4 w-4" />
        </Menu.Trigger>
      </Tooltip>
      <Menu.Portal>
        <Menu.Positioner side={side} sideOffset={8} align="end" className="z-50">
          <Menu.Popup className="w-64 rounded-xl border border-border bg-popover text-popover-foreground shadow-xl p-1.5 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            <Menu.Item
              onClick={() => startNewCopilotSession()}
              className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm font-medium text-primary cursor-pointer outline-none data-[highlighted]:bg-accent"
            >
              <Plus className="h-4 w-4" />
              <span>New chat</span>
            </Menu.Item>

            <div className="my-1 border-t border-border" />

            <div className="max-h-60 overflow-y-auto space-y-0.5">
              {copilotSessions.map((session) => {
                const isActive = session.id === activeSession?.id;
                return (
                  <div
                    key={session.id}
                    className={`group flex items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 transition-colors ${
                      isActive ? 'bg-accent/80' : 'hover:bg-accent/60'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => selectCopilotSession(session.id)}
                      className="flex-1 min-w-0 text-left flex items-center gap-2 cursor-pointer"
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                          isActive ? 'bg-primary' : 'bg-transparent'
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <p
                          className={`text-sm truncate ${
                            isActive ? 'font-semibold text-foreground' : 'font-medium text-foreground'
                          }`}
                        >
                          {session.title}
                        </p>
                        <p className="text-xs text-muted-foreground tabular-nums">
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
              })}
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );

  const renderMessages = () => (
    <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3.5">
      {copilotMessages.length === 0 ? (
        <div className="py-6 text-center space-y-3">
          <div className="mx-auto h-9 w-9 rounded-lg bg-primary/10 text-primary flex items-center justify-center">
            <Sparkles className="h-4 w-4" />
          </div>
          <div>
            <p className="text-sm font-medium text-foreground">How can Copilot help?</p>
            <p className="text-xs text-muted-foreground mt-0.5">
              Ask about docs, messages, budgets, or scheduling.
            </p>
          </div>
          <div className="flex flex-wrap justify-center gap-1.5 pt-1">
            {quickPrompts.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => sendCopilotPrompt(p)}
                className="rounded-full border border-border bg-background/80 px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent hover:border-primary/35 transition-[transform,background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
              >
                {p}
              </button>
            ))}
          </div>
        </div>
      ) : (
        copilotMessages.map((m) => (
          <div
            key={m.id}
            className={m.role === 'user' ? 'flex flex-col items-end' : 'flex flex-col items-start'}
          >
            <div
              className={`max-w-[92%] rounded-xl px-3.5 py-2.5 text-sm leading-relaxed ${
                m.role === 'user'
                  ? 'bg-primary text-primary-foreground'
                  : 'border border-border bg-muted/40 text-foreground'
              }`}
            >
              <div className="whitespace-pre-line">
                {m.content.split('**').map((part, i) =>
                  i % 2 === 1 ? (
                    <strong
                      key={i}
                      className={
                        m.role === 'user'
                          ? 'font-semibold text-primary-foreground'
                          : 'font-semibold text-foreground'
                      }
                    >
                      {part}
                    </strong>
                  ) : (
                    <span key={i}>{part}</span>
                  )
                )}
              </div>

              {m.citations && m.citations.length > 0 && (
                <div className="mt-2.5 pt-2 border-t border-border/80 flex flex-wrap gap-1.5">
                  {m.citations.map((c, idx) => (
                    <Button
                      key={idx}
                      variant="outline"
                      size="sm"
                      onClick={() => navigateToEntity(c.module, c.entityId)}
                      className="h-7 px-2.5 text-xs text-primary hover:border-primary/40"
                    >
                      <span>{c.label}</span>
                      <ArrowUpRight className="h-3 w-3" />
                    </Button>
                  ))}
                </div>
              )}

              {m.actionProposal && (
                <div className="mt-2.5 rounded-lg border border-primary/25 bg-card p-3">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs font-semibold text-primary">
                      Suggested Action
                    </span>
                    {m.actionProposal.confirmed && (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="h-3.5 w-3.5" /> Done
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground mb-2.5">
                    {m.actionProposal.description}
                  </p>
                  <Button
                    variant={m.actionProposal.confirmed ? 'outline' : 'default'}
                    size="sm"
                    disabled={m.actionProposal.confirmed}
                    onClick={() => confirmCopilotAction(m.id)}
                    className={`w-full ${
                      m.actionProposal.confirmed
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 opacity-100'
                        : ''
                    }`}
                  >
                    {m.actionProposal.confirmed ? (
                      <span className="inline-flex items-center gap-1">
                        <Check className="h-3.5 w-3.5" /> Action Completed
                      </span>
                    ) : (
                      m.actionProposal.label
                    )}
                  </Button>
                </div>
              )}
            </div>
            <span className="mt-1 text-xs tabular-nums text-muted-foreground px-1">
              {m.timestamp}
            </span>
          </div>
        ))
      )}
      <div ref={messagesEndRef} />
    </div>
  );

  // RIGHT DOCKED SIDEBAR MODE
  if (copilotDockPosition === 'right') {
    if (!copilotOpen) return null;

    return (
      <aside className="w-[380px] max-w-[92vw] shrink-0 border-l border-border bg-card flex flex-col h-full z-30 shadow-lg">
        <div className="h-14 px-4 border-b border-border flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="bg-primary/10 text-primary rounded-md p-1.5 shrink-0 inline-flex items-center justify-center">
              <Sparkles className="h-4 w-4" />
            </span>
            <span className="text-sm font-semibold text-foreground shrink-0">Copilot</span>
            <span className="text-xs text-muted-foreground truncate">
              {activeSession?.title ?? 'New chat'}
            </span>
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
                <Plus className="h-4 w-4" />
              </button>
            </Tooltip>
            <Tooltip content="Dock to bottom" side="bottom">
              <button
                type="button"
                onClick={() => setCopilotDockPosition('bottom')}
                aria-label="Dock to bottom"
                className={iconBtnClass}
              >
                <PanelBottom className="h-4 w-4" />
              </button>
            </Tooltip>
            <Tooltip content="Close Copilot" shortcut="⌘J" side="bottom">
              <button
                type="button"
                onClick={() => setCopilotOpen(false)}
                aria-label="Close Copilot"
                className={iconBtnClass}
              >
                <X className="h-4 w-4" />
              </button>
            </Tooltip>
          </div>
        </div>

        {renderMessages()}

        <form onSubmit={handleSubmit} className="p-3.5 border-t border-border">
          <div className="flex items-center gap-2 rounded-xl border border-border bg-background px-3 py-1.5 focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/10 transition-[border-color,box-shadow] duration-150">
            <input
              ref={expandedInputRef}
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask Copilot..."
              className="flex-1 h-8 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            <button
              type="submit"
              disabled={!input.trim()}
              aria-label="Send prompt"
              className="size-8 rounded-lg bg-primary text-primary-foreground inline-flex items-center justify-center transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] disabled:opacity-40 disabled:pointer-events-none cursor-pointer shrink-0"
            >
              <ArrowUp className="h-4 w-4" />
            </button>
          </div>
        </form>
      </aside>
    );
  }

  // TRUE VIEWPORT-CENTERED FLOATING DOCK MODE
  if (!copilotOpen) {
    if (activeModule === 'home' || activeModule === 'chat') {
      return null;
    }

    return (
      <form
        onSubmit={handleSubmit}
        className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 w-[min(90vw,400px)]"
      >
        <div className="rounded-full border border-border/80 ring-1 ring-black/[0.03] dark:ring-white/[0.04] bg-card/90 backdrop-blur-xl shadow-[0_8px_30px_rgba(0,0,0,0.08),0_1px_3px_rgba(0,0,0,0.06)] dark:shadow-[0_12px_36px_rgba(0,0,0,0.42),0_1px_3px_rgba(0,0,0,0.2)] px-3.5 py-2 flex items-center gap-2.5 transition-[transform,border-color,box-shadow] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)_and_(pointer:fine)]:hover:-translate-y-0.5 [@media(hover:hover)_and_(pointer:fine)]:hover:border-border active:scale-[0.985] focus-within:border-primary/50 focus-within:ring-primary/15">
          <Sparkles className="h-4 w-4 text-primary shrink-0" />
          <input
            type="text"
            value={input}
            onFocus={() => setCopilotOpen(true)}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask Copilot..."
            className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none min-w-0"
          />
          <kbd className="hidden sm:inline-flex items-center rounded border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[10px] font-mono tabular-nums text-muted-foreground shrink-0">
            ⌘J
          </kbd>
        </div>
      </form>
    );
  }

  return (
    <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 w-[min(92vw,560px)]">
      <div className="copilot-panel-enter">
        {/* Floating Conversation Panel */}
        <div className="mb-2 flex max-h-[58vh] flex-col overflow-hidden rounded-2xl border border-border/80 ring-1 ring-black/[0.04] dark:ring-white/[0.05] bg-card/95 backdrop-blur-xl shadow-[0_16px_48px_rgba(0,0,0,0.14),0_2px_6px_rgba(0,0,0,0.06)] dark:shadow-[0_20px_56px_rgba(0,0,0,0.5),0_2px_6px_rgba(0,0,0,0.25)]">
          <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="bg-primary/10 text-primary rounded-md p-1.5 shrink-0 inline-flex items-center justify-center">
                <Sparkles className="h-4 w-4" />
              </span>
              <span className="text-sm font-semibold text-foreground shrink-0">Copilot</span>
              <span className="text-xs text-muted-foreground truncate">
                {activeSession?.title ?? 'New chat'}
              </span>
            </div>

            <div className="flex items-center gap-0.5 shrink-0">
              {renderHistoryMenu('top')}
              <Tooltip content="New chat" side="top">
                <button
                  type="button"
                  onClick={startNewCopilotSession}
                  aria-label="New chat"
                  className={iconBtnClass}
                >
                  <Plus className="h-4 w-4" />
                </button>
              </Tooltip>
              <Tooltip content="Dock to right sidebar" side="top">
                <button
                  type="button"
                  onClick={() => setCopilotDockPosition('right')}
                  aria-label="Dock to right sidebar"
                  className={iconBtnClass}
                >
                  <PanelRight className="h-4 w-4" />
                </button>
              </Tooltip>
              <Tooltip content="Collapse" shortcut="⌘J" side="top">
                <button
                  type="button"
                  onClick={() => setCopilotOpen(false)}
                  aria-label="Collapse Copilot"
                  className={iconBtnClass}
                >
                  <ChevronDown className="h-4 w-4" />
                </button>
              </Tooltip>
            </div>
          </div>

          {renderMessages()}
        </div>

        {/* Glass Input Bar Beneath */}
        <form
          onSubmit={handleSubmit}
          className="rounded-2xl border border-border/80 ring-1 ring-black/[0.03] dark:ring-white/[0.04] bg-card/95 backdrop-blur-xl shadow-[0_8px_30px_rgba(0,0,0,0.10)] px-4 py-2 flex items-center gap-2.5 focus-within:border-primary/50 focus-within:ring-primary/15 transition-[border-color,box-shadow] duration-150"
        >
          <Sparkles className="h-4 w-4 text-primary shrink-0" />
          <input
            ref={expandedInputRef}
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask Copilot across Docs, Chat, Base..."
            className="flex-1 h-8 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <button
            type="submit"
            disabled={!input.trim()}
            aria-label="Send prompt"
            className="size-8 rounded-xl bg-primary text-primary-foreground inline-flex items-center justify-center transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] disabled:opacity-40 disabled:pointer-events-none cursor-pointer shrink-0"
          >
            <ArrowUp className="h-4 w-4" />
          </button>
        </form>
      </div>
    </div>
  );
};
