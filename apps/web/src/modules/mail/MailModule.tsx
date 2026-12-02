import React, { useEffect, useMemo, useState } from 'react';
import {
  Archive,
  Bug,
  CheckSquare,
  Forward,
  Mail,
  MailOpen,
  Pencil,
  Reply,
  Send,
  Sparkles,
  Star,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { canViewEmail, getCollaboratorIdsForGuest } from '../../lib/permissions';
import type { MailFolder } from '../../types/achilles';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { SearchInput } from '../../components/ui/SearchInput';
import { Tooltip } from '../../components/ui/tooltip';

const FOLDER_LABEL: Record<MailFolder, string> = {
  inbox: 'Inbox',
  starred: 'Starred',
  sent: 'Sent',
  drafts: 'Drafts',
  archive: 'Archive',
};

export const MailModule: React.FC = () => {
  const {
    currentUser,
    emails,
    mailFolder,
    activeEmailId,
    setActiveEmailId,
    composeMailOpen,
    setComposeMailOpen,
    composeMailTo,
    composeMailSubject,
    openComposeMail,
    sendEmail,
    replyToEmail,
    toggleStarEmail,
    archiveEmail,
    markEmailRead,
    convertEmailToTask,
    reportIssue,
    shareEmailToChat,
    users,
    channels,
    projects,
    spaces,
    teams,
    externalContacts,
    setCopilotOpen,
    sendCopilotPrompt,
  } = useAchilles();

  const [listSearch, setListSearch] = useState('');
  const [replyDraft, setReplyDraft] = useState('');
  const [reportedEmailIds, setReportedEmailIds] = useState<Record<string, boolean>>({});

  // Compose Modal state
  const [toInput, setToInput] = useState('');
  const [subjectInput, setSubjectInput] = useState('');
  const [bodyInput, setBodyInput] = useState('');
  const [showAutocomplete, setShowAutocomplete] = useState(false);

  useEffect(() => {
    if (composeMailOpen) {
      setToInput(composeMailTo);
      setSubjectInput(composeMailSubject);
      setBodyInput('');
      setShowAutocomplete(false);
    }
  }, [composeMailOpen, composeMailTo, composeMailSubject]);

  const userEmails = useMemo(
    () => emails.filter((e) => canViewEmail(currentUser, e)),
    [emails, currentUser]
  );

  const folderEmails = useMemo(() => {
    const q = listSearch.trim().toLowerCase();
    return userEmails.filter((e) => {
      const inFolder = mailFolder === 'starred' ? e.starred : e.folder === mailFolder;
      if (!inFolder) return false;
      if (!q) return true;
      return (
        e.subject.toLowerCase().includes(q) ||
        e.fromName.toLowerCase().includes(q) ||
        e.fromEmail.toLowerCase().includes(q) ||
        e.preview.toLowerCase().includes(q)
      );
    });
  }, [userEmails, mailFolder, listSearch]);

  const activeEmail = useMemo(
    () => userEmails.find((e) => e.id === activeEmailId) ?? folderEmails[0] ?? null,
    [userEmails, activeEmailId, folderEmails]
  );

  const isGuest = currentUser.orgRole === 'guest';
  const guestCollaboratorIds = useMemo(
    () =>
      isGuest
        ? getCollaboratorIdsForGuest(currentUser, channels, projects, spaces, teams)
        : null,
    [isGuest, currentUser, channels, projects, spaces, teams]
  );

  const contactSuggestions = useMemo(() => {
    const allowedUsers = guestCollaboratorIds
      ? users.filter((u) => guestCollaboratorIds.has(u.id))
      : users;
    const domain = currentUser.email.split('@')[1]?.toLowerCase();
    const allowedExternal = isGuest
      ? externalContacts.filter(
          (c) =>
            c.email.toLowerCase() === currentUser.email.toLowerCase() ||
            (domain ? c.email.toLowerCase().endsWith(`@${domain}`) : false)
        )
      : externalContacts;

    const map = new Map<string, { name: string; email: string; tag: string }>();
    for (const u of allowedUsers) {
      map.set(u.email.toLowerCase(), { name: u.name, email: u.email, tag: u.departmentName });
    }
    for (const c of allowedExternal) {
      const key = c.email.toLowerCase();
      if (!map.has(key)) {
        map.set(key, { name: c.name, email: c.email, tag: c.company });
      }
    }
    if (isGuest) {
      for (const em of userEmails) {
        if (em.fromEmail.toLowerCase() !== currentUser.email.toLowerCase()) {
          const k = em.fromEmail.toLowerCase();
          if (!map.has(k)) {
            map.set(k, { name: em.fromName, email: em.fromEmail, tag: 'Mail Contact' });
          }
        }
        if (em.toEmail.toLowerCase() !== currentUser.email.toLowerCase()) {
          const k = em.toEmail.toLowerCase();
          if (!map.has(k)) {
            map.set(k, { name: em.toEmail, email: em.toEmail, tag: 'Mail Contact' });
          }
        }
      }
    }

    const all = Array.from(map.values());
    const q = toInput.trim().toLowerCase();
    if (!q) return all.slice(0, 6);
    return all
      .filter((c) => c.name.toLowerCase().includes(q) || c.email.toLowerCase().includes(q))
      .slice(0, 6);
  }, [users, externalContacts, guestCollaboratorIds, isGuest, currentUser.email, userEmails, toInput]);

  const handleReply = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeEmail || !replyDraft.trim()) return;
    replyToEmail(activeEmail.id, replyDraft);
    setReplyDraft('');
  };

  const handleComposeSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!toInput.trim() || !bodyInput.trim()) return;
    sendEmail({ to: toInput, subject: subjectInput, body: bodyInput });
  };

  return (
    <div className="h-full flex flex-col bg-background overflow-hidden">
      {/* Flush h-14 Top Toolbar */}
      <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <Mail className="h-5 w-5 text-primary shrink-0" />
          <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
            {FOLDER_LABEL[mailFolder]}
          </h1>
          <span className="shrink-0 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
            {folderEmails.length}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <SearchInput
            value={listSearch}
            onChange={setListSearch}
            placeholder="Search mail..."
            className="w-48 sm:w-56"
          />
          <Button variant="default" size="md" onClick={() => openComposeMail()} className="shrink-0">
            <Pencil className="h-4 w-4" />
            <span>Compose</span>
          </Button>
        </div>
      </header>

      {/* 2-Pane Split Client */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Left: Email List Pane */}
        <div className="w-[340px] max-w-[44%] shrink-0 border-r border-border bg-card overflow-y-auto pb-20 divide-y divide-border">
          {folderEmails.length === 0 ? (
            <div className="py-12 px-4 text-center text-sm text-muted-foreground">
              No emails in {FOLDER_LABEL[mailFolder]}.
            </div>
          ) : (
            folderEmails.map((em) => {
              const selected = activeEmail?.id === em.id;
              return (
                <div
                  key={em.id}
                  onClick={() => setActiveEmailId(em.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setActiveEmailId(em.id);
                    }
                  }}
                  className={`w-full px-4 py-3.5 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.99] cursor-pointer ${
                    selected ? 'bg-primary/10' : 'hover:bg-accent/50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      {em.unread && (
                        <span className="h-2 w-2 rounded-full bg-primary shrink-0" aria-label="Unread" />
                      )}
                      <span
                        className={`text-sm truncate ${
                          em.unread ? 'font-semibold text-foreground' : 'font-medium text-foreground'
                        }`}
                      >
                        {em.folder === 'sent' ? `To: ${em.toEmail}` : em.fromName}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className="text-xs font-mono text-muted-foreground tabular-nums">
                        {em.timestamp}
                      </span>
                      <Tooltip content={em.starred ? 'Unstar' : 'Star'}>
                        <button
                          type="button"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            toggleStarEmail(em.id);
                          }}
                          className="p-1 rounded text-muted-foreground hover:text-amber-500 transition-[transform,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
                          aria-label={em.starred ? 'Unstar email' : 'Star email'}
                        >
                          <Star
                            className={`h-4 w-4 ${
                              em.starred ? 'text-amber-400 fill-amber-400' : ''
                            }`}
                          />
                        </button>
                      </Tooltip>
                    </div>
                  </div>

                  <p
                    className={`mt-1 text-sm truncate ${
                      em.unread ? 'font-semibold text-foreground' : 'text-foreground/90'
                    }`}
                  >
                    {em.subject}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground line-clamp-2 leading-snug">
                    {em.preview}
                  </p>

                  {em.labels && em.labels.length > 0 && (
                    <div className="mt-2 flex items-center gap-1.5 flex-wrap">
                      {em.labels.map((lbl) => (
                        <span
                          key={lbl}
                          className="rounded border border-border bg-muted/50 px-1.5 py-0.5 text-xs font-medium text-muted-foreground"
                        >
                          {lbl}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Right: Reading Pane + Inline Quick Reply */}
        <div className="flex-1 min-w-0 flex flex-col bg-background overflow-hidden">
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
              {/* Reading Action Bar */}
              <div className="px-6 py-2.5 border-b border-border bg-card/60 flex flex-wrap items-center justify-between gap-2">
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
                    onClick={() => {
                      reportIssue({
                        title: activeEmail.subject || `Issue from ${activeEmail.fromName}`,
                        notes: activeEmail.body,
                        issueType: 'bug',
                        sourceType: 'mail',
                        sourceLabel: `Mail: ${activeEmail.fromName}`,
                        sourceModule: 'mail',
                        sourceEntityId: activeEmail.id,
                      });
                      setReportedEmailIds((prev) => ({ ...prev, [activeEmail.id]: true }));
                    }}
                    className={
                      reportedEmailIds[activeEmail.id]
                        ? 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                        : ''
                    }
                  >
                    <Bug className="h-3.5 w-3.5" />
                    {reportedEmailIds[activeEmail.id] ? 'Sent to Triage' : 'Report Issue'}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => shareEmailToChat(activeEmail.id)}
                  >
                    <Forward className="h-3.5 w-3.5" />
                    Forward to Chat
                  </Button>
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
              <div className="flex-1 overflow-y-auto px-6 py-5 pb-24 space-y-5">
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <h2 className="text-lg font-semibold tracking-tight text-foreground">
                      {activeEmail.subject}
                    </h2>
                    <span className="text-xs font-mono text-muted-foreground tabular-nums shrink-0 mt-1">
                      {activeEmail.timestamp}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-3 pb-3 border-b border-border">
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
              <form onSubmit={handleReply} className="p-4 border-t border-border bg-card">
                <div className="rounded-lg border border-input bg-background p-3 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/15">
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground mb-1.5">
                    <Reply className="h-3.5 w-3.5" />
                    <span>
                      Reply to <strong className="text-foreground">{activeEmail.fromName}</strong>
                    </span>
                  </div>
                  <textarea
                    rows={2}
                    value={replyDraft}
                    onChange={(e) => setReplyDraft(e.target.value)}
                    placeholder="Write a quick reply..."
                    className="w-full resize-none bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
                  />
                  <div className="mt-2 pt-2 border-t border-border flex items-center justify-between">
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
      </div>

      {/* COMPOSE MAIL MODAL */}
      <Dialog open={composeMailOpen} onOpenChange={setComposeMailOpen}>
        <DialogContent
          title="Compose Email"
          description="Send via Achilles Mail with team directory autocomplete."
          className="max-w-xl p-0 overflow-hidden"
        >
          <form onSubmit={handleComposeSubmit}>
            <div className="p-5 space-y-3.5">
              <div className="relative">
                <label className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5">
                  To
                </label>
                <input
                  type="email"
                  required
                  value={toInput}
                  onFocus={() => setShowAutocomplete(true)}
                  onBlur={() => setTimeout(() => setShowAutocomplete(false), 120)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && showAutocomplete) {
                      e.preventDefault();
                      e.stopPropagation();
                      setShowAutocomplete(false);
                    }
                  }}
                  onChange={(e) => {
                    setToInput(e.target.value);
                    setShowAutocomplete(true);
                  }}
                  placeholder="Recipient email or search Contacts..."
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />

                {showAutocomplete && contactSuggestions.length > 0 && (
                  <div className="absolute left-0 right-0 top-[64px] z-30 rounded-md border border-border bg-popover shadow-lg divide-y divide-border max-h-48 overflow-y-auto">
                    {contactSuggestions.map((c) => (
                      <button
                        key={c.email}
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setToInput(c.email);
                          setShowAutocomplete(false);
                        }}
                        className="w-full flex items-center justify-between px-3 py-2 text-left hover:bg-accent text-sm cursor-pointer"
                      >
                        <span className="font-medium text-foreground">{c.name}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {c.email} · {c.tag}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5">
                  Subject
                </label>
                <input
                  type="text"
                  required
                  value={subjectInput}
                  onChange={(e) => setSubjectInput(e.target.value)}
                  placeholder="Email subject..."
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5">
                  Message
                </label>
                <textarea
                  rows={6}
                  required
                  value={bodyInput}
                  onChange={(e) => setBodyInput(e.target.value)}
                  placeholder="Write your email..."
                  className="w-full rounded-md border border-input bg-background px-3 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
              </div>
            </div>

            <div className="px-5 py-3 bg-muted/40 border-t border-border flex items-center justify-between">
              <span className="text-xs text-muted-foreground">
                From: {currentUser.email}
              </span>
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" onClick={() => setComposeMailOpen(false)}>
                  Discard
                </Button>
                <Button type="submit" size="sm">
                  <Send className="h-3.5 w-3.5" />
                  Send Email
                </Button>
              </div>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
};
