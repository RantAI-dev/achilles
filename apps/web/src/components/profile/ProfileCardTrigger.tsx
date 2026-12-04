import React from 'react';
import { useProfileCard } from './profileCardStore';

interface ProfileCardTriggerProps {
  userId: string;
  children: React.ReactNode;
  className?: string;
}

/** Wraps an avatar or a name so a click (or Enter / Space) opens that person's profile card. */
export const ProfileCardTrigger: React.FC<ProfileCardTriggerProps> = ({ userId, children, className }) => {
  const { open } = useProfileCard();
  return (
    <button
      type="button"
      className={className ?? 'inline-flex rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'}
      aria-haspopup="dialog"
      onClick={(event) => {
        event.stopPropagation();
        open(userId, event.currentTarget);
      }}
    >
      {children}
    </button>
  );
};
