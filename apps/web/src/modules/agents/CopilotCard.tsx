import React from 'react';
import { ChevronRight, Sparkles } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useIsPhone } from '../../lib/phone';
import { useAchilles } from '../../store/AchillesContext';

/** Copilot on top of the agent list on a phone, which has no Copilot button in its top bar. */
export const CopilotCard: React.FC = () => {
  const isPhone = useIsPhone();
  const { canAccess } = useAccess();
  const { copilotOpen, setCopilotOpen } = useAchilles();
  if (!isPhone || !canAccess('copilot')) return null;
  return (
    <button
      type="button"
      onClick={() => setCopilotOpen(true)}
      aria-label="Open Copilot"
      aria-expanded={copilotOpen}
      className="mb-4 flex w-full items-center gap-3 rounded-lg border border-border bg-card p-4 text-left outline-none transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.98] active:bg-hover motion-reduce:transition-none cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-ai-soft text-ai">
        <Sparkles className="h-[18px] w-[18px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-foreground">Copilot</span>
        <span className="block truncate text-xs text-fg-2">Ask about your work, or have it done</span>
      </span>
      <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-fg-3" />
    </button>
  );
};
