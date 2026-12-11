import React, { useState } from 'react';
import { Archive, Bug, CheckSquare, Forward, Mail, MailOpen, Reply, Send, Sparkles, Star } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { Button } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import { useAchilles } from '../../store/AchillesContext';
import type { EmailMessage } from '../../types/achilles';
import { useShareEmailToChat } from '../chat/useShareEmailToChat';
import { MailPhoneBar } from './MailPhoneBar';

/** The reading pane: actions, the message and its thread, and a quick reply. Full screen on a phone. */
export const MailReader: React.FC<{ activeEmail: EmailMessage | null; className?: string; onBack: () => void }> = ({
  activeEmail,
  className,
  onBack,
}) => {
  const {
    currentUser,
    replyToEmail,
    toggleStarEmail,
    archiveEmail,
    markEmailRead,
    convertEmailToTask,
    setCopilotOpen,
    sendCopilotPrompt,
    reportIssue,
  } = useAchilles();
  const { canAccess } = useAccess();
  const canChat = canAccess('chat');
  const shareEmailToChat = useShareEmailToChat(canChat);
  const [replyDraft, setReplyDraft] = useState('');
  const [replyFocused, setReplyFocused] = useState(false);
  // On a phone the reply rests as a pill and opens full width while it is being written.
  const replyOpen = replyFocused || replyDraft.trim() !== '';
  const [reportedEmailIds, setReportedEmailIds] = useState<Record<string, boolean>>({});

  const report = (email: EmailMessage) => {
    reportIssue({
      title: email.subject || `Issue from ${email.fromName}`,
      notes: email.body,
      issueType: 'bug',
      sourceType: 'mail',
      sourceLabel: `Mail: ${email.fromName}`,
      sourceModule: 'mail',
      sourceEntityId: email.id,
    });
    setReportedEmailIds((prev) => ({ ...prev, [email.id]: true }));
  };

  const handleReply = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeEmail || !replyDraft.trim()) return;
    replyToEmail(activeEmail.id, replyDraft);
    setReplyDraft('');
  };

  return (
    <div className={cn('flex-1 min-w-0 flex flex-col bg-background overflow-hidden', className)}>
      {!activeEmail ? (
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center text-muted-foreground">
          <MailOpen className="h-9 w-9 mb-2.5 opacity-40" />
          <p className="text-sm font-medium text-foreground">Select an email to read</p>
          <p className="text-xs mt-1">
            Convert any thread into Tasks, forward to Chat, or summarize with Copilot.
          </p>
        </div>
      ) : (
        <>
          <MailPhoneBar email={activeEmail} reported={Boolean(reportedEmailIds[activeEmail.id])} onReport={report} onBack={onBack} />
          {/* Reading Action Bar */}
          <div className="max-md:hidden px-6 py-2.5 border-b border-border bg-card/60 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              {currentUser.orgRole !== 'guest' && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => convertEmailToTask(activeEmail.id)}
                  className={
                    activeEmail.convertedTaskId
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : ''
                  }
                >
                  <CheckSquare className="h-3.5 w-3.5" />
                  {activeEmail.convertedTaskId ? 'Synced in Tasks' : 'Turn into Task'}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => report(activeEmail)}
                className={
                  reportedEmailIds[activeEmail.id]
                    ? 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    : ''
                }
              >
                <Bug className="h-3.5 w-3.5" />
                {reportedEmailIds[activeEmail.id] ? 'Sent to Triage' : 'Report Issue'}
              </Button>
              {canChat && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void shareEmailToChat(activeEmail)}
                >
                  <Forward className="h-3.5 w-3.5" />
                  Forward to Chat
                </Button>
              )}
              <Button
                variant="copilot"
                size="sm"
                onClick={() => {
                  setCopilotOpen(true);
                  sendCopilotPrompt(`Summarize email "${activeEmail.subject}" from ${activeEmail.fromName}`);
                }}
              >
                <Sparkles className="h-3.5 w-3.5 text-primary" />
                Summarize Email
              </Button>
            </div>

            <div className="flex items-center gap-1.5">
              <Tooltip content={activeEmail.unread ? 'Mark as read' : 'Mark as unread'}>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => markEmailRead(activeEmail.id, !activeEmail.unread)}
                >
                  <Mail className="h-3.5 w-3.5" />
                  {activeEmail.unread ? 'Mark Read' : 'Mark Unread'}
                </Button>
              </Tooltip>
              <Tooltip content={activeEmail.starred ? 'Unstar' : 'Star'}>
                <Button
                  variant="ghost"
                  size="iconSm"
                  onClick={() => toggleStarEmail(activeEmail.id)}
                  aria-label={activeEmail.starred ? 'Unstar email' : 'Star email'}
                >
                  <Star
                    className={`h-4 w-4 ${
                      activeEmail.starred ? 'text-amber-400 fill-amber-400' : ''
                    }`}
                  />
                </Button>
              </Tooltip>
              {activeEmail.folder !== 'archive' && (
                <Tooltip content="Archive">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => archiveEmail(activeEmail.id)}
                  >
                    <Archive className="h-3.5 w-3.5" />
                    Archive
                  </Button>
                </Tooltip>
              )}
            </div>
          </div>

          {/* Email Thread Body */}
          <div className="flex-1 overflow-y-auto px-6 py-5 pb-24 max-md:px-4 max-md:pb-6 space-y-5">
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-3">
                <h2 className="text-lg font-semibold tracking-tight text-foreground">
                  {activeEmail.subject}
                </h2>
                <span className="text-xs font-mono text-muted-foreground tabular-nums shrink-0 mt-1">
                  {activeEmail.timestamp}
                </span>
              </div>

              <div className="flex items-center justify-between gap-3 pb-3 border-b border-border max-md:flex-wrap">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-foreground">
                    {activeEmail.fromName}{' '}
                    <span className="font-mono text-xs font-normal text-muted-foreground">
                      &lt;{activeEmail.fromEmail}&gt;
                    </span>
                  </p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    To: <span className="font-mono">{activeEmail.toEmail}</span>
                  </p>
                </div>
                {activeEmail.labels && (
                  <div className="flex items-center gap-1.5">
                    {activeEmail.labels.map((lbl) => (
                      <span
                        key={lbl}
                        className="rounded border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-muted-foreground"
                      >
                        {lbl}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="text-sm text-foreground/90 leading-relaxed whitespace-pre-wrap">
                {activeEmail.body}
              </div>
            </div>

            {/* Thread Replies */}
            {(activeEmail.threadReplies?.length ?? 0) > 0 && (
              <div className="space-y-3 pt-3 border-t border-border">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground tabular-nums">
                  Thread Replies ({activeEmail.threadReplies?.length})
                </p>
                {activeEmail.threadReplies!.map((rep) => (
                  <div
                    key={rep.id}
                    className="rounded-lg border border-border bg-muted/30 p-4 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-foreground">
                        {rep.fromName}{' '}
                        <span className="font-mono font-normal text-xs text-muted-foreground">
                          &lt;{rep.fromEmail}&gt;
                        </span>
                      </span>
                      <span className="text-xs font-mono text-muted-foreground tabular-nums">
                        {rep.timestamp}
                      </span>
                    </div>
                    <p className="text-sm text-foreground/90 leading-relaxed whitespace-pre-wrap">
                      {rep.body}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Inline Quick Reply */}
          <form
            onSubmit={handleReply}
            className={cn(
              'p-4 border-t border-border bg-card',
              replyOpen
                ? 'max-md:px-0 max-md:pt-0 max-md:pb-[env(safe-area-inset-bottom)]'
                : 'max-md:border-t-0 max-md:bg-transparent max-md:px-3 max-md:pt-2 max-md:pb-[max(env(safe-area-inset-bottom),12px)]',
            )}
          >
            <div
              className={cn(
                'rounded-lg border border-input bg-background p-3 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/15',
                replyOpen
                  ? 'max-md:rounded-none max-md:border-0 max-md:px-4 max-md:focus-within:ring-0'
                  : 'max-md:flex max-md:items-center max-md:rounded-full max-md:py-0 max-md:pl-4 max-md:pr-1.5 max-md:shadow-sm',
              )}
            >
              <div className={cn('flex items-center gap-1.5 text-xs text-muted-foreground mb-1.5', !replyOpen && 'max-md:hidden')}>
                <Reply className="h-3.5 w-3.5" />
                <span>
                  Reply to <strong className="text-foreground">{activeEmail.fromName}</strong>
                </span>
              </div>
              <textarea
                rows={2}
                value={replyDraft}
                onChange={(e) => setReplyDraft(e.target.value)}
                onFocus={() => setReplyFocused(true)}
                onBlur={() => setReplyFocused(false)}
                placeholder="Write a quick reply..."
                aria-label={`Reply to ${activeEmail.fromName}`}
                className={cn(
                  'w-full resize-none bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none',
                  replyOpen ? 'max-md:min-h-16' : 'max-md:h-11 max-md:py-3 max-md:leading-5',
                )}
              />
              <div className={cn('mt-2 pt-2 border-t border-border flex items-center justify-between', !replyOpen && 'max-md:hidden')}>
                <span className="text-xs text-muted-foreground">
                  Verified workspace mail
                </span>
                <Button type="submit" size="sm" disabled={!replyDraft.trim()}>
                  <Send className="h-3.5 w-3.5" />
                  Send Reply
                </Button>
              </div>
            </div>
          </form>
        </>
      )}
    </div>
  );
};
