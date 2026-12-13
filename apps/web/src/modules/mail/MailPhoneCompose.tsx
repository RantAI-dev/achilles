import React, { useEffect, useState } from 'react';
import { ArrowLeft, Send } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { cn } from '../../lib/cn';
import { usePhoneBack } from '../../lib/usePhoneBack';
import { PHONE_ICON_BUTTON } from './phoneIconButton';

const ROW = 'flex items-center gap-3 px-4 min-h-12 border-b border-border';
const FIELD =
  'flex-1 min-w-0 h-12 bg-transparent text-base text-foreground placeholder:text-muted-foreground outline-none';

interface Suggestion {
  name: string;
  email: string;
  tag: string;
}

/**
 * Compose on a phone, as in Gmail: a full-screen page instead of a dialog. Back on the left,
 * send on the right, then From, To, Subject as rows and the message filling the rest.
 * Leaving with something written asks first, since there are no drafts yet.
 */
export const MailPhoneCompose: React.FC<{
  open: boolean;
  /** What compose opened with (from Contacts, a link). With a recipient, writing starts in the message. */
  initialTo: string;
  initialSubject: string;
  from: string;
  to: string;
  subject: string;
  body: string;
  suggestions: Suggestion[];
  onTo: (value: string) => void;
  onSubject: (value: string) => void;
  onBody: (value: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  onClose: () => void;
}> = ({ open, initialTo, initialSubject, from, to, subject, body, suggestions, onTo, onSubject, onBody, onSubmit, onClose }) => {
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(-1);
  const prefilled = initialTo !== '';

  useEffect(() => {
    if (!open) {
      setShowSuggestions(false);
      setConfirmOpen(false);
      setHighlighted(-1);
    }
  }, [open]);

  const canSend = to.trim() !== '' && body.trim() !== '';
  const written = (value: string, initial = '') => value.trim() !== '' && value.trim() !== initial.trim();
  const dirty = written(to, initialTo) || written(subject, initialSubject) || written(body);
  const back = () => (dirty ? setConfirmOpen(true) : onClose());
  usePhoneBack(open, () => {
    // Back over the question answers it with "Keep editing".
    if (confirmOpen) setConfirmOpen(false);
    else back();
    return !dirty;
  });

  if (!open) return null;

  const address = to.trim().toLowerCase();
  const complete = suggestions.some((c) => c.email.toLowerCase() === address);
  const suggesting = showSuggestions && !complete && suggestions.length > 0;
  const pick = (email: string) => {
    onTo(email);
    setShowSuggestions(false);
    setHighlighted(-1);
  };

  return (
    <form
      onSubmit={onSubmit}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !confirmOpen) {
          e.preventDefault();
          if (suggesting) setShowSuggestions(false);
          else back();
        }
      }}
      role="dialog"
      aria-modal="true"
      aria-label="New email"
      className="md:hidden fixed inset-0 z-50 flex flex-col bg-background pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] animate-in fade-in-0 slide-in-from-bottom-4 duration-200 motion-reduce:animate-none"
    >
      <div className="h-14 shrink-0 px-2 pt-[env(safe-area-inset-top)] box-content flex items-center gap-1">
        <button type="button" onClick={back} aria-label="Close compose" className={cn(PHONE_ICON_BUTTON, 'text-foreground active:bg-accent')}>
          <ArrowLeft className="h-6 w-6" />
        </button>
        <h2 className="flex-1 text-lg font-semibold text-foreground">Compose</h2>
        <button
          type="submit"
          disabled={!canSend}
          aria-label="Send email"
          className={cn(
            PHONE_ICON_BUTTON,
            canSend ? 'text-primary active:bg-accent' : 'text-muted-foreground/50 cursor-default'
          )}
        >
          <Send className="h-[22px] w-[22px]" />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col">
        <div className={cn(ROW, 'text-base')}>
          <span className="w-16 shrink-0 text-muted-foreground">From</span>
          <span className="min-w-0 truncate text-foreground">{from}</span>
        </div>

        <div className={ROW}>
          <label htmlFor="phone-compose-to" className="w-16 shrink-0 text-base text-muted-foreground">
            To
          </label>
          <input
            id="phone-compose-to"
            // Text, not email: an email field may not take the combobox role. The pattern keeps its check.
            type="text"
            inputMode="email"
            autoCapitalize="none"
            spellCheck={false}
            pattern="\s*\S+@\S+\s*"
            title="An email address, such as name@company.com"
            required
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={suggesting}
            aria-controls="phone-compose-contacts"
            aria-activedescendant={suggesting && highlighted >= 0 ? `phone-compose-contact-${highlighted}` : undefined}
            autoFocus={!prefilled}
            autoComplete="off"
            value={to}
            onFocus={() => setShowSuggestions(true)}
            onBlur={() => setTimeout(() => setShowSuggestions(false), 120)}
            onChange={(e) => {
              onTo(e.target.value);
              setShowSuggestions(true);
              setHighlighted(-1);
            }}
            onKeyDown={(e) => {
              if (!suggesting) return;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const step = e.key === 'ArrowDown' ? 1 : -1;
                const from = highlighted < 0 && step < 0 ? 0 : highlighted;
                setHighlighted((from + step + suggestions.length) % suggestions.length);
              } else if (e.key === 'Enter' && highlighted >= 0) {
                e.preventDefault();
                pick(suggestions[highlighted].email);
              }
            }}
            className={FIELD}
          />
        </div>

        {suggesting && (
          <ul id="phone-compose-contacts" role="listbox" aria-label="Contacts" className="border-b border-border py-1">
            {suggestions.map((c, i) => (
              <li
                key={c.email}
                id={`phone-compose-contact-${i}`}
                role="option"
                aria-selected={i === highlighted}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(c.email)}
                className={cn(
                  'min-h-12 px-4 py-2 flex flex-col items-start active:bg-accent transition-colors duration-150 cursor-pointer',
                  i === highlighted && 'bg-accent'
                )}
              >
                <span className="text-base text-foreground">{c.name}</span>
                <span className="text-sm text-muted-foreground truncate max-w-full">
                  {c.email} · {c.tag}
                </span>
              </li>
            ))}
          </ul>
        )}
        {/* Hidden, not unmounted, while contacts show: a remount would pull focus out of To mid-word. */}
        <div className={suggesting ? 'hidden' : 'contents'}>
          <div className={ROW}>
            <input
              type="text"
              value={subject}
              onChange={(e) => onSubject(e.target.value)}
              placeholder="Subject"
              aria-label="Subject"
              className={FIELD}
            />
          </div>
          <textarea
            value={body}
            autoFocus={prefilled}
            onChange={(e) => onBody(e.target.value)}
            placeholder="Compose email"
            aria-label="Message"
            className="flex-1 min-h-40 w-full resize-none bg-transparent px-4 py-3 text-base text-foreground placeholder:text-muted-foreground outline-none"
          />
        </div>
      </div>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent
          title="Discard this email?"
          description="What you wrote will be lost."
          className="max-w-sm p-0 overflow-hidden"
        >
          <div className="px-5 py-3.5 bg-muted/40 flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmOpen(false)}>
              Keep editing
            </Button>
            <Button type="button" size="sm" onClick={onClose}>
              Discard
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </form>
  );
};
