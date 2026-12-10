import React from 'react';
import { ArrowUp, Bot, MessageSquareText, X } from 'lucide-react';
import { AgentAvatar } from '../../components/ui/AgentAvatar';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import { useAchilles } from '../../store/AchillesContext';
import { useComposerHeight } from '../chat/useComposerHeight';
import type { CopilotScope } from '../../types/achilles';
import { ComposerAskMenu } from './ComposerAskMenu';
import { HOME_CHIP, HistoryMenu, useViewableAgents } from './HomeComposerMenus';
import type { ComponentProps } from 'react';
import { isEnterToSend } from '../../lib/enterToSend';

const STARTERS: { label: string; scope: CopilotScope }[] = [
  { label: 'Summarize my unread inbox', scope: 'comms' },
  { label: 'Review pending approvals', scope: 'tasks' },
  { label: 'Check my overdue tasks', scope: 'tasks' },
  { label: 'Draft a Q4 launch update', scope: 'files' },
];

interface HomeComposerProps {
  value: string;
  onChange: (v: string) => void;
  onSend: (text?: string, scope?: CopilotScope) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  history: Omit<ComponentProps<typeof HistoryMenu>, 'align' | 'variant'>;
  /** Shown only when a conversation already exists. */
  onResume?: () => void;
  /** "dock" pins it to the bottom of Home; "widget" sits in the Home grid like any other widget. */
  variant?: 'dock' | 'widget';
  className?: string;
}

/**
 * The Home Copilot box, pinned to the bottom centre of Home: one row of suggestion chips over a
 * text row that grows while typing and a control bar. Short content leaves it at the bottom of the
 * screen (mt-auto); long content scrolls under it (sticky).
 */
export const HomeComposer: React.FC<HomeComposerProps> = ({ value, onChange, onSend, textareaRef, history, onResume, variant = 'dock', className }) => {
  const { setCopilotScope, setHomeSelectedAgentId } = useAchilles();
  // Publishes the composer height so toasts dock above it instead of covering it.
  const composerRef = useComposerHeight<HTMLDivElement>();
  const { selected } = useViewableAgents();

  return (
    <div
      ref={composerRef}
      className={cn(
        variant === 'widget'
          ? 'grid w-full gap-2.5'
          : [
              'sticky bottom-4 z-10 mx-auto mt-auto grid w-full max-w-[720px] gap-2',
              // Content scrolling under the box fades out instead of showing between the chips.
              'before:pointer-events-none before:absolute before:-inset-x-6 before:-bottom-4 before:-top-6 before:-z-10 before:bg-gradient-to-t before:from-background before:from-60% before:to-transparent',
            ],
        className
      )}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSend();
        }}
        className={cn(variant === 'dock' && 'order-last', 'rounded-[18px] bg-card px-3.5 pb-2 pt-3 shadow-[inset_0_0_0_1px_var(--border),0_16px_40px_-16px_rgb(16_24_64/0.2)] transition-shadow duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] focus-within:shadow-[inset_0_0_0_1px_var(--input),0_0_0_3px_var(--ai-soft)]')}
      >
        {selected && (
          <span className="mb-1 inline-flex items-center gap-1.5 rounded-full bg-ai-soft px-2.5 py-0.5 text-xs font-medium text-foreground">
            <AgentAvatar icon={selected.icon} tone={selected.accentTone} size="xs" className="h-4 w-4" />
            <span>@{selected.handle}</span>
            <button
              type="button"
              aria-label="Clear selected agent"
              onClick={() => setHomeSelectedAgentId(null)}
              className="rounded-full p-0.5 hover:bg-hover cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        )}
        <textarea
          ref={textareaRef}
          rows={1}
          value={value}
          aria-label="Ask Copilot"
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (isEnterToSend(e)) {
              e.preventDefault();
              onSend();
            }
          }}
          placeholder={
            selected ? `Message @${selected.handle} (${selected.name})...` : 'Ask Copilot anything, or tell it what to do...'
          }
          className="block w-full resize-none bg-transparent pb-2 pt-0.5 text-sm leading-5 text-foreground placeholder:text-fg-3 focus:outline-none"
        />
        <div className="flex items-center gap-1.5">
          <ComposerAskMenu />
          {/* On a phone the chip row is hidden (it would sit over the list), so history moves here. */}
          <span className="sm:hidden">
            {onResume ? (
              <Tooltip content="Continue chat" side="top">
                <button type="button" onClick={onResume} aria-label="Continue chat" className="grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-hover hover:text-foreground cursor-pointer">
                  <MessageSquareText className="h-4 w-4" />
                </button>
              </Tooltip>
            ) : (
              <HistoryMenu align="start" variant="icon" {...history} />
            )}
          </span>
          <div className="flex-1" />
          <Tooltip content="Send" shortcut="↵" side="top">
            <button
              type="submit"
              disabled={!value.trim()}
              aria-label="Send message"
              className="size-8 shrink-0 rounded-full bg-primary text-primary-foreground inline-flex items-center justify-center outline-none transition-[transform,opacity,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-primary-hover active:scale-[0.97] disabled:bg-muted disabled:text-fg-3 disabled:pointer-events-none cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ArrowUp className="h-4 w-4" />
            </button>
          </Tooltip>
        </div>
      </form>

      {/* One row: whatever does not fit wraps below and is clipped. The history chip comes first so it
          never clips: "Continue chat" while a conversation is open, otherwise the recent-chats list. */}
      <div className={cn('hidden h-7 flex-wrap gap-1.5 overflow-hidden sm:flex', variant === 'dock' && 'justify-center')}>
        {onResume ? (
          <button type="button" onClick={onResume} className={HOME_CHIP}>
            <MessageSquareText className="h-3.5 w-3.5 text-muted-foreground" />
            Continue chat
          </button>
        ) : (
          <HistoryMenu align="start" variant="chip" {...history} />
        )}
        {(selected ? selected.starterPrompts.slice(0, 3).map((p) => ({ label: p, scope: undefined })) : STARTERS).map((s) => (
          <button
            key={s.label}
            type="button"
            onClick={() => {
              if (s.scope) setCopilotScope(s.scope);
              onSend(s.label, s.scope);
            }}
            className={HOME_CHIP}
          >
            {selected && <Bot className="h-3.5 w-3.5 text-ai" />}
            {s.label}
          </button>
        ))}
      </div>
    </div>
  );
};
