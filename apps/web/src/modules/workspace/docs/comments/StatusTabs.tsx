// Which threads the panel lists. Tabs, so that "Open" is not one more button of that name on the screen.
import React from 'react';
import { cn } from '../../../../lib/cn';

const TABS = [
  { value: 'open', label: 'Open' },
  { value: 'resolved', label: 'Resolved' },
] as const;

type Status = (typeof TABS)[number]['value'];

export const StatusTabs: React.FC<{ value: Status; onChange: (value: Status) => void; panel: string }> = (props) => {
  const { value, onChange, panel } = props;
  const move = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = value === 'open' ? 'resolved' : 'open';
    onChange(next);
    event.currentTarget.querySelector<HTMLElement>(`[data-status="${next}"]`)?.focus();
  };
  return (
    <div role="tablist" aria-label="Which comments" onKeyDown={move} className="inline-flex rounded-md border border-border bg-muted/60 p-0.5">
      {TABS.map((tab) => (
        <button
          key={tab.value}
          type="button"
          role="tab"
          data-status={tab.value}
          aria-selected={tab.value === value}
          aria-controls={panel}
          tabIndex={tab.value === value ? 0 : -1}
          onClick={() => onChange(tab.value)}
          className={cn(
            'h-7 cursor-pointer rounded-[5px] px-2.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring',
            tab.value === value ? 'bg-background text-foreground shadow-2xs' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
};
