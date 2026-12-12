import React from 'react';
import { Sparkles } from 'lucide-react';
import { useAchilles } from '../../../store/AchillesContext';

/** Copilot on a phone: a button floating at the bottom right (above the tab bar, when there is one) that opens the Copilot sheet. */
export const PhoneCopilotButton: React.FC = () => {
  const { copilotOpen, setCopilotOpen } = useAchilles();
  if (copilotOpen) return null;
  return (
    <button
      data-phone-copilot
      type="button"
      aria-label="Open Copilot"
      aria-expanded={copilotOpen}
      onClick={() => setCopilotOpen(true)}
      className="absolute right-4 bottom-[calc(var(--phone-tab-clear,calc(env(safe-area-inset-bottom)+18px))-2px)] z-30 h-11 inline-flex items-center gap-1.5 rounded-full bg-background pl-3.5 pr-4 text-[15px] font-medium text-ai shadow-(--float-shadow) transition-transform duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.96] motion-reduce:transition-none cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Sparkles aria-hidden="true" className="h-[18px] w-[18px]" />
      Copilot
    </button>
  );
};
