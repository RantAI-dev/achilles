import React from 'react';
import { useProfileCardStore } from './profileCardStore';

/**
 * Renders the open profile card. Mounted once in the shell. W2-7 slice C replaces this body with the
 * real card (it reads `useProfileCardStore` and the directory hooks).
 */
export const ProfileCardHost: React.FC = () => {
  const userId = useProfileCardStore((s) => s.userId);
  if (!userId) return null;
  return null;
};
