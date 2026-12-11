import React from 'react';
import { PersonAvatar } from '../../components/profile/PersonAvatar';
import { useAchilles } from '../../store/AchillesContext';
import type { EmailMessage } from '../../types/achilles';

/** The sender's avatar on a phone mail row, as Gmail shows it: a teammate gets their own colour, anyone else a neutral circle. */
export const MailSenderAvatar: React.FC<{ email: EmailMessage; className?: string }> = ({ email, className }) => {
  const { users } = useAchilles();
  const sent = email.folder === 'sent';
  const address = (sent ? email.toEmail : email.fromEmail).toLowerCase();
  const user = users.find((u) => u.email.toLowerCase() === address);
  return <PersonAvatar userId={user?.id ?? ''} name={sent ? email.toEmail : email.fromName} size="lg" className={className} />;
};
