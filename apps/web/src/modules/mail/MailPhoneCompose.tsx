import React, { useEffect, useState } from 'react';
import { ArrowLeft, Send } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { cn } from '../../lib/cn';

const ICON_BUTTON =
  'h-10 w-10 shrink-0 grid place-items-center rounded-full transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.92] motion-reduce:transition-none cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring';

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
}> = ({ open, from, to, subject, body, suggestions, onTo, onSubject, onBody, onSubmit, onClose }) => {
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  useEffect(() => {
    if (!open) {
      setShowSuggestions(false);
      setConfirmOpen(false);
    }
  }, [open]);

  if (!open) return null;

  const canSend = to.trim() !== '' && body.trim() !== '';
  const dirty = to.trim() !== '' || subject.trim() !== '' || body.trim() !== '';
  const back = () => (dirty ? setConfirmOpen(true) : onClose());
  const suggesting = showSuggestions && suggestions.length > 0;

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
      aria-label="New email"
      className="md:hidden fixed inset-0 z-50 flex flex-col bg-background animate-in fade-in-0 slide-in-from-bottom-4 duration-200 motion-reduce:animate-none"
    >
      <div className="h-14 shrink-0 px-2 pt-[env(safe-area-inset-top)] box-content flex items-center gap-1">
        <button type="button" onClick={back} aria-label="Close compose" className={cn(ICON_BUTTON, 'text-foreground active:bg-accent')}>
          <ArrowLeft className="h-6 w-6" />
        </button>
        <h2 className="flex-1 text-lg font-semibold text-foreground">Compose</h2>
        <button
          type="submit"
          disabled={!canSend}
          aria-label="Send email"
          className={cn(
            ICON_BUTTON,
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
            type="email"
            required
            autoFocus={to === ''}
            autoComplete="off"
            value={to}
            onFocus={() => setShowSuggestions(true)}
            onBlur={() => setTimeout(() => setShowSuggestions(false), 120)}
            onChange={(e) => {
              onTo(e.target.value);
              setShowSuggestions(true);
            }}
            className={FIELD}
          />
        </div>

        {suggesting ? (
          <ul aria-label="Contacts" className="border-b border-border py-1">
            {suggestions.map((c) => (
              <li key={c.email}>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    onTo(c.email);
                    setShowSuggestions(false);
                  }}
                  className="w-full min-h-12 px-4 py-2 flex flex-col items-start text-left active:bg-accent transition-colors duration-150 cursor-pointer"
                >
                  <span className="text-base text-foreground">{c.name}</span>
                  <span className="text-sm text-muted-foreground truncate max-w-full">
                    {c.email} · {c.tag}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <>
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
              autoFocus={to !== ''}
              onChange={(e) => onBody(e.target.value)}
              placeholder="Compose email"
              aria-label="Message"
              className="flex-1 min-h-40 w-full resize-none bg-transparent px-4 py-3 text-base text-foreground placeholder:text-muted-foreground outline-none"
            />
          </>
        )}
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
