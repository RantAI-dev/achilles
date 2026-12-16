import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Mail, Pencil, Send, Star } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useExternalContacts } from '../../api/queries/useContacts';
import { useGuestCollaboratorIds } from '../chat/useGuestCollaboratorIds';
import { useAchilles } from '../../store/AchillesContext';
import { buildMailContactSuggestions } from './contactSuggestions';
import { MailPhoneCompose } from './MailPhoneCompose';
import { MailReader } from './MailReader';
import { MailSenderAvatar } from './MailSenderAvatar';
import { MAIL_FOLDER_LABEL } from './mailFolders';
import { setMailReaderOpen, useMailReaderOpen } from './mailReaderState';
import { MAIL_SEARCH_ID, setMailSearchOpen, useMailSearchOpen } from './mailSearchState';
import { useIsPhone } from '../../lib/phone';
import { usePhoneBack } from '../../lib/usePhoneBack';
import { canViewEmail } from '../../lib/permissions';
import type { EmailMessage } from '../../types/achilles';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { SearchInput } from '../../components/ui/SearchInput';
import { Tooltip } from '../../components/ui/tooltip';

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
    reportIssue,
    toggleStarEmail,
    users,
  } = useAchilles();
  const { canAccess } = useAccess();

  const [listSearch, setListSearch] = useState('');
  const readerOpen = useMailReaderOpen();
  const searchOpen = useMailSearchOpen();
  const isPhone = useIsPhone();
  useEffect(() => () => setMailSearchOpen(false), []);
  usePhoneBack(isPhone && readerOpen, () => setMailReaderOpen(false));

  // On a phone the list and the email replace each other, so focus moves along: to the back button
  // when an email opens, and to the row it came from on return (Compose once that row is gone).
  const phoneReading = isPhone && readerOpen;
  const readerBack = useRef<HTMLButtonElement>(null);
  const openRow = useRef<HTMLDivElement>(null);
  const wasReading = useRef(false);
  useEffect(() => {
    if (phoneReading) readerBack.current?.focus({ preventScroll: true });
    else if (wasReading.current) (openRow.current ?? composeButton.current)?.focus();
    wasReading.current = phoneReading;
  }, [phoneReading]);

  // Compose covers the page on a phone: what is behind it is out of reach, and focus returns on close.
  const phoneCompose = isPhone && composeMailOpen;
  const composeButton = useRef<HTMLButtonElement>(null);
  const wasComposing = useRef(false);
  useEffect(() => {
    if (wasComposing.current && !phoneCompose) composeButton.current?.focus({ preventScroll: true });
    wasComposing.current = phoneCompose;
  }, [phoneCompose]);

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
  const { data: acceptedExternalContacts = [] } = useExternalContacts(
    { status: 'accepted' },
    { enabled: canAccess('contacts') && !isGuest }
  );
  const guestCollaboratorIds = useGuestCollaboratorIds();

  const contactSuggestions = useMemo(
    () =>
      buildMailContactSuggestions({
        users,
        acceptedExternalContacts,
        guestCollaboratorIds,
        isGuest,
        currentUserEmail: currentUser.email,
        userEmails,
        query: toInput,
      }),
    [
      users,
      acceptedExternalContacts,
      guestCollaboratorIds,
      isGuest,
      currentUser.email,
      userEmails,
      toInput,
    ]
  );

  const open = (id: string) => {
    setActiveEmailId(id);
    setMailReaderOpen(true);
  };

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

  const handleComposeSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!toInput.trim() || !bodyInput.trim()) return;
    sendEmail({ to: toInput.trim(), subject: subjectInput, body: bodyInput });
  };

  return (
    <div className="h-full flex flex-col bg-background overflow-hidden">
      {/* Flush h-14 Top Toolbar */}
      <header inert={phoneCompose} className={`h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-4 shrink-0 max-md:gap-2 max-md:px-4 max-md:border-b-0 max-md:bg-background ${readerOpen || !searchOpen ? 'max-md:hidden' : ''}`}>
        <div className="flex items-center gap-2.5 min-w-0 max-md:hidden">
          <Mail className="h-5 w-5 text-primary shrink-0" />
          <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
            {MAIL_FOLDER_LABEL[mailFolder]}
          </h1>
          <span className="shrink-0 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
            {folderEmails.length}
          </span>
        </div>

        <div id={MAIL_SEARCH_ID} className="flex items-center gap-2 shrink-0 max-md:flex-1 max-md:min-w-0">
          <SearchInput
            value={listSearch}
            onChange={setListSearch}
            placeholder="Search mail..."
            className="w-48 sm:w-56 max-md:w-auto max-md:flex-1 max-md:min-w-0"
            // Remounts when the phone search opens, so autoFocus raises the keyboard in the same tap.
            key={searchOpen ? 'search-open' : 'search-closed'}
            autoFocus={searchOpen}
            inputClassName="max-md:h-12 max-md:rounded-full max-md:border-transparent max-md:bg-muted max-md:pl-11 max-md:text-base max-md:focus:border-transparent max-md:focus:ring-0"
          />
          <button
            type="button"
            onClick={() => {
              setListSearch('');
              setMailSearchOpen(false);
            }}
            className="md:hidden shrink-0 h-11 px-1 text-[15px] font-medium text-foreground cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
          >
            Cancel
          </button>
          {!isPhone && (
          <Button
            variant="default"
            size="md"
            onClick={() => openComposeMail()}
            aria-label="Compose"
            className="shrink-0 max-md:hidden"
          >
            <Pencil className="h-4 w-4" />
            Compose
          </Button>
          )}
        </div>
      </header>

      {/* 2-Pane Split Client */}
      <div inert={phoneCompose} className="flex-1 flex min-h-0 overflow-hidden">
        {/* Left: Email List Pane */}
        <div className={`w-[340px] max-w-[44%] shrink-0 border-r border-border bg-card overflow-y-auto pb-20 divide-y divide-border max-md:w-full max-md:max-w-none max-md:border-r-0 max-md:bg-background max-md:divide-y-0 max-md:pt-1 max-md:pb-16 ${readerOpen ? 'max-md:hidden' : ''}`}>
          {folderEmails.length === 0 ? (
            <div className="py-12 px-4 text-center text-sm text-muted-foreground">
              No emails in {MAIL_FOLDER_LABEL[mailFolder]}.
            </div>
          ) : (
            folderEmails.map((em) => {
              const selected = activeEmail?.id === em.id;
              return (
                <div
                  key={em.id}
                  ref={selected ? openRow : undefined}
                  onClick={() => open(em.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      open(em.id);
                    }
                  }}
                  className={`w-full px-4 py-3.5 max-md:scroll-my-20 max-md:py-2.5 max-md:flex max-md:gap-3 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.99] cursor-pointer ${
                    selected ? 'bg-primary/10 max-md:bg-transparent' : 'hover:bg-accent/50'
                  }`}
                >
                  <MailSenderAvatar email={em} className="md:hidden mt-0.5" />
                  <div className="min-w-0 max-md:flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      {em.unread && (
                        <span className="h-2 w-2 rounded-full bg-primary shrink-0 max-md:hidden" aria-label="Unread" />
                      )}
                      {/* A phone marks unread by weight alone, as Gmail does, which a screen reader cannot tell. */}
                      {em.unread && isPhone && <span className="sr-only">Unread</span>}
                      <span
                        className={`text-sm truncate ${
                          em.unread ? 'font-semibold text-foreground' : 'font-medium text-foreground max-md:font-normal max-md:text-foreground/80'
                        }`}
                      >
                        {em.folder === 'sent' ? `To: ${em.toEmail}` : em.fromName}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className={`text-xs font-mono text-muted-foreground tabular-nums max-md:font-sans ${em.unread ? 'max-md:font-semibold max-md:text-foreground' : ''}`}>
                        {em.timestamp}
                      </span>
                      <Tooltip content={em.starred ? 'Unstar' : 'Star'}>
                        <button
                          type="button"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            toggleStarEmail(em.id);
                          }}
                          className="p-1 max-md:p-3.5 max-md:-m-2.5 rounded text-muted-foreground hover:text-amber-500 transition-[transform,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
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
                      em.unread ? 'font-semibold text-foreground' : 'text-foreground/90 max-md:text-foreground/80'
                    }`}
                  >
                    {em.subject}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground line-clamp-2 leading-snug max-md:text-sm max-md:line-clamp-1">
                    {em.preview}
                  </p>

                  {em.labels && em.labels.length > 0 && (
                    <div className="mt-2 flex items-center gap-1.5 flex-wrap">
                      {em.labels.map((lbl) => (
                        <span
                          key={lbl}
                          className="rounded border border-border bg-muted/50 px-1.5 py-0.5 text-xs font-medium text-muted-foreground max-md:border-0 max-md:bg-muted"
                        >
                          {lbl}
                        </span>
                      ))}
                    </div>
                  )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Gmail's compose button on a phone, floating over the list above the tab bar. */}
        {isPhone && !readerOpen && !searchOpen && (
          <button
            ref={composeButton}
            type="button"
            data-phone-fab=""
            onClick={() => openComposeMail()}
            className="md:hidden absolute right-4 bottom-[calc(var(--phone-tab-clear,18px)-2px)] z-30 h-11 inline-flex items-center gap-2 rounded-full bg-primary pl-4 pr-5 text-[15px] font-medium text-primary-foreground shadow-(--fab-shadow) transition-transform duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.96] motion-reduce:transition-none cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Pencil aria-hidden="true" className="h-[18px] w-[18px]" />
            Compose
          </button>
        )}

        {/* Keyed: the reply being written and the scroll position belong to one email. */}
        <MailReader
          key={activeEmail?.id ?? 'none'}
          activeEmail={activeEmail}
          reported={activeEmail !== null && Boolean(reportedEmailIds[activeEmail.id])}
          onReport={report}
          backRef={readerBack}
          className={readerOpen ? '' : 'max-md:hidden'}
          onBack={() => setMailReaderOpen(false)}
        />
      </div>

      {/* COMPOSE MAIL: a full-screen page on a phone, a dialog on desktop */}
      {isPhone ? (
        <MailPhoneCompose
          open={composeMailOpen}
          initialTo={composeMailTo}
          initialSubject={composeMailSubject}
          from={currentUser.email}
          to={toInput}
          subject={subjectInput}
          body={bodyInput}
          suggestions={contactSuggestions}
          onTo={setToInput}
          onSubject={setSubjectInput}
          onBody={setBodyInput}
          onSubmit={handleComposeSubmit}
          onClose={() => setComposeMailOpen(false)}
        />
      ) : (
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
      )}
    </div>
  );
};
