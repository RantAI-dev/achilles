import React from 'react';
import { Lock } from 'lucide-react';

/**
 * The pill marking a file that AI governance excludes from Copilot and agent retrieval.
 * A plain span with ordinary text: a live-region role here would collide with the
 * Drive's own status lines, and the words already read fine on their own.
 */
export const AiExcludedBadge: React.FC = () => (
  <span className="inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300 shrink-0">
    <Lock className="h-3 w-3" aria-hidden="true" />
    AI excluded
  </span>
);
