import React from 'react';
import { useAccess } from '../../api/AccessProvider';
import { useAchilles } from '../../store/AchillesContext';

export const WatermarkOverlay: React.FC = () => {
  const { watermarkEnabled, currentUser } = useAchilles();
  const { canAccess } = useAccess();
  if (!watermarkEnabled || !canAccess('dlp')) return null;

  const stamp = `${currentUser.name} · ${currentUser.email} · ACHILLES DLP`;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-40 overflow-hidden select-none opacity-[0.09] dark:opacity-[0.12]"
    >
      <div className="grid grid-cols-3 gap-y-28 gap-x-12 -rotate-24 scale-125 py-16">
        {Array.from({ length: 15 }).map((_, i) => (
          <div key={i} className="text-center font-mono text-xs font-semibold tracking-widest text-slate-900 dark:text-slate-100 whitespace-nowrap">
            {stamp}
          </div>
        ))}
      </div>
    </div>
  );
};
