import React from 'react';
import { Archive, Bug, CheckSquare, ChevronLeft, Forward, Mail, MoreHorizontal, Sparkles, Star } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../components/ui/menu';
import { cn } from '../../lib/cn';
import { useAchilles } from '../../store/AchillesContext';
import type { EmailMessage } from '../../types/achilles';
import { useShareEmailToChat } from '../chat/useShareEmailToChat';

const ICON_BUTTON =
  'h-10 w-10 shrink-0 grid place-items-center rounded-full text-foreground transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.92] active:bg-accent motion-reduce:transition-none cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * The phone's bar over an open email: back on the left, the frequent actions as icons on the
 * right, and the rest in a ⋯ menu, so every desktop action is still one or two taps away.
 */
export const MailPhoneBar: React.FC<{
  email: EmailMessage;
  reported: boolean;
  onReport: (email: EmailMessage) => void;
  onBack: () => void;
}> = ({ email, reported, onReport, onBack }) => {
  const { currentUser, toggleStarEmail, archiveEmail, markEmailRead, convertEmailToTask, setCopilotOpen, sendCopilotPrompt } =
    useAchilles();
  const { canAccess } = useAccess();
  const canChat = canAccess('chat');
  const shareEmailToChat = useShareEmailToChat(canChat);

  return (
    <div className="md:hidden h-14 shrink-0 px-2 pt-[env(safe-area-inset-top)] box-content flex items-center gap-0.5 border-b border-border">
      <button type="button" onClick={onBack} aria-label="Back to inbox" className={ICON_BUTTON}>
        <ChevronLeft className="h-6 w-6" />
      </button>
      <span className="flex-1" />
      <button
        type="button"
        aria-label="Summarize with Copilot"
        onClick={() => {
          setCopilotOpen(true);
          sendCopilotPrompt(`Summarize email "${email.subject}" from ${email.fromName}`);
        }}
        className={cn(ICON_BUTTON, 'text-ai')}
      >
        <Sparkles className="h-5 w-5" />
      </button>
      <button
        type="button"
        aria-label={email.starred ? 'Unstar email' : 'Star email'}
        aria-pressed={email.starred}
        onClick={() => toggleStarEmail(email.id)}
        className={ICON_BUTTON}
      >
        <Star className={cn('h-5 w-5', email.starred && 'text-amber-400 fill-amber-400')} />
      </button>
      {email.folder !== 'archive' && (
        <button
          type="button"
          aria-label="Archive"
          onClick={() => {
            archiveEmail(email.id);
            onBack();
          }}
          className={ICON_BUTTON}
        >
          <Archive className="h-5 w-5" />
        </button>
      )}
      <MenuRoot>
        <MenuTrigger aria-label="More actions" className={ICON_BUTTON}>
          <MoreHorizontal className="h-5 w-5" />
        </MenuTrigger>
        <MenuContent side="bottom" align="end" className="min-w-52">
          <MenuItem onClick={() => markEmailRead(email.id, !email.unread)} className="py-2.5">
            <Mail className="h-4 w-4" />
            {email.unread ? 'Mark as read' : 'Mark as unread'}
          </MenuItem>
          {currentUser.orgRole !== 'guest' && (
            <MenuItem onClick={() => convertEmailToTask(email.id)} className="py-2.5">
              <CheckSquare className="h-4 w-4" />
              {email.convertedTaskId ? 'Synced in Tasks' : 'Turn into task'}
            </MenuItem>
          )}
          <MenuItem onClick={() => onReport(email)} disabled={reported} className="py-2.5">
            <Bug className="h-4 w-4" />
            {reported ? 'Sent to Triage' : 'Report issue'}
          </MenuItem>
          {canChat && (
            <MenuItem onClick={() => void shareEmailToChat(email)} className="py-2.5">
              <Forward className="h-4 w-4" />
              Forward to Chat
            </MenuItem>
          )}
        </MenuContent>
      </MenuRoot>
    </div>
  );
};
