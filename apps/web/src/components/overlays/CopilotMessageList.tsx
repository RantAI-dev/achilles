import React, { useState } from 'react';
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  FileText,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import type {
  AgentDefinition,
  CopilotCitation,
  CopilotMessage,
  ModuleId,
} from '../../types/achilles';
import { AgentAvatar } from '../ui/AgentAvatar';
import { Button } from '../ui/button';
import { cn } from '../../lib/cn';
import { WorkCommandList } from '../../modules/tasks/workCommands/WorkCommandList';
import { ServerWorkCommandList } from '../../modules/tasks/serverWork/copilot/ServerWorkCommandList';
import type { CopilotWorkCommands } from '../../modules/tasks/workCommands/useCopilotWorkCommands';

interface CopilotMessageListProps {
  messages: CopilotMessage[];
  onConfirmAction: (messageId: string) => void;
  onDismissAction?: (messageId: string) => void;
  onNavigate: (module: ModuleId, entityId?: string) => void;
  variant?: 'inline' | 'drawer';
  scrollEndRef?: React.RefObject<HTMLDivElement | null>;
  agents?: AgentDefinition[];
  workCommands?: CopilotWorkCommands;
}

const CitationGroup: React.FC<{
  citations: CopilotCitation[];
  onNavigate: (module: ModuleId, entityId?: string) => void;
  compact?: boolean;
}> = ({ citations, onNavigate, compact = false }) => {
  const [expanded, setExpanded] = useState(true);

  if (citations.length === 0) return null;

  return (
    <div className={cn('pt-2.5 border-t border-border/70', compact ? 'mt-2.5' : 'mt-3')}>
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors duration-150 cursor-pointer"
      >
        <FileText className="h-3 w-3 shrink-0" />
        <span className="tabular-nums">
          Checked {citations.length} source{citations.length === 1 ? '' : 's'}
        </span>
        <ChevronDown
          className={cn(
            'h-3 w-3 transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
            expanded ? 'rotate-0' : '-rotate-90'
          )}
        />
      </button>

      {expanded && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {citations.map((c, idx) => (
            <button
              key={`${c.label}-${idx}`}
              type="button"
              onClick={() => onNavigate(c.module, c.entityId)}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:border-primary/40 hover:bg-accent transition-[transform,background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
            >
              <span className="truncate max-w-[180px]">{c.label}</span>
              <ArrowUpRight className="h-3 w-3 text-muted-foreground shrink-0" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export const CopilotMessageList: React.FC<CopilotMessageListProps> = ({
  messages,
  onConfirmAction,
  onDismissAction,
  onNavigate,
  variant = 'inline',
  scrollEndRef,
  agents,
  workCommands,
}) => {
  const isInline = variant === 'inline';

  return (
    <div className={cn(isInline ? 'space-y-5' : 'space-y-3.5')}>
      {messages.map((m) => {
        const isUser = m.role === 'user';
        const proposal = m.actionProposal;
        const msgAgent = m.agentId && agents ? agents.find((a) => a.id === m.agentId) : undefined;

        return (
          <div
            key={m.id}
            className={cn(
              'flex flex-col',
              isUser ? 'items-end' : 'items-start'
            )}
          >
            {isUser ? (
              <div
                className={cn(
                  'rounded-2xl bg-primary text-primary-foreground text-sm leading-relaxed',
                  isInline ? 'max-w-[82%] px-4 py-2.5' : 'max-w-[92%] px-3.5 py-2.5 rounded-xl'
                )}
              >
                <div className="whitespace-pre-line">{m.content}</div>
              </div>
            ) : (
              <div
                className={cn(
                  'w-full text-sm leading-relaxed text-foreground',
                  isInline
                    ? 'rounded-2xl border border-border/80 bg-card/60 px-4 py-3.5'
                    : 'max-w-[92%] rounded-xl border border-border bg-muted/40 px-3.5 py-2.5'
                )}
              >
                {isInline && (
                  <div className="flex items-center gap-2 mb-2">
                    {msgAgent ? (
                      <>
                        <AgentAvatar icon={msgAgent.icon} tone={msgAgent.accentTone} size="xs" />
                        <span className="text-xs font-semibold text-foreground">
                          {msgAgent.name}
                        </span>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          @{msgAgent.handle}
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="h-5 w-5 rounded-md bg-primary/10 text-primary inline-flex items-center justify-center shrink-0">
                          <Sparkles className="h-3 w-3" />
                        </span>
                        <span className="text-xs font-semibold text-foreground">Copilot</span>
                      </>
                    )}
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {m.timestamp}
                    </span>
                  </div>
                )}

                {m.rbacFilterNotice && (
                  <div className="mb-2.5 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                    <ShieldAlert className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                    <span>{m.rbacFilterNotice}</span>
                  </div>
                )}

                <div className="whitespace-pre-line">
                  {m.content.split('**').map((part, i) =>
                    i % 2 === 1 ? (
                      <strong key={i} className="font-semibold text-foreground">
                        {part}
                      </strong>
                    ) : (
                      <span key={i}>{part}</span>
                    )
                  )}
                </div>

                {m.citations && m.citations.length > 0 && (
                  <CitationGroup
                    citations={m.citations}
                    onNavigate={onNavigate}
                    compact={!isInline}
                  />
                )}

                {proposal && (
                  <div className="mt-3 rounded-xl border border-border bg-background p-3 space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <p className="text-xs font-medium text-foreground leading-snug">
                        {proposal.description}
                      </p>
                      {proposal.confirmed && (
                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400 shrink-0">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          <span>Done</span>
                        </span>
                      )}
                      {proposal.cancelled && !proposal.confirmed && (
                        <span className="text-xs font-medium text-muted-foreground shrink-0">
                          Canceled
                        </span>
                      )}
                    </div>

                    {!proposal.confirmed && !proposal.cancelled ? (
                      <div className="flex items-center gap-2">
                        <Button
                          variant="default"
                          size="sm"
                          onClick={() => onConfirmAction(m.id)}
                          className="h-7 px-3 text-xs"
                        >
                          <Check className="h-3.5 w-3.5" />
                          <span>{proposal.label}</span>
                        </Button>
                        {onDismissAction && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => onDismissAction(m.id)}
                            className="h-7 px-3 text-xs text-muted-foreground"
                          >
                            Cancel
                          </Button>
                        )}
                      </div>
                    ) : proposal.confirmed ? (
                      <div className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                        <Check className="h-3.5 w-3.5" />
                        <span>Completed</span>
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            )}

            {(isUser || !isInline) && (
              <span className="mt-1 text-xs tabular-nums text-muted-foreground px-1">
                {m.timestamp}
              </span>
            )}
          </div>
        );
      })}
      {workCommands?.kind === 'api' ? (
        <ServerWorkCommandList controller={workCommands} variant={variant} />
      ) : (
        <WorkCommandList
          surface={variant === 'inline' ? 'inline' : 'drawer'}
          variant={variant}
          onNavigate={onNavigate}
        />
      )}
      {scrollEndRef && <div ref={scrollEndRef} />}
    </div>
  );
};
