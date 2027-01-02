import React, { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../../components/ui/menu';
import { cn } from '../../../lib/cn';

const pickClass =
  'inline-flex h-7 max-w-48 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium text-foreground transition-colors duration-150 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

/** One choice inside the filter sentence: a soft highlight that opens a menu, never a bordered field. */
export const SentencePick: React.FC<{
  label: string;
  icon: React.ReactNode;
  value: string;
  options: { value: string; label: string; icon: React.ReactNode }[];
  onChange: (value: string) => void;
  set?: boolean;
  ariaLabel: string;
}> = ({ label, icon, value, options, onChange, set, ariaLabel }) => {
  const [open, setOpen] = useState(false);
  return (
    <MenuRoot open={open} onOpenChange={setOpen}>
      <MenuTrigger aria-label={`${ariaLabel}: ${label}`} className={cn(pickClass, set ? 'bg-brand-soft hover:bg-brand-soft-2' : 'bg-hover hover:bg-brand-soft')}>
        <span className="inline-flex shrink-0 text-fg-2">{icon}</span>
        <span className="truncate">{label}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-fg-3" aria-hidden="true" />
      </MenuTrigger>
      <MenuContent side="bottom" align="end" className="min-w-48">
        <MenuRadioGroup
          value={value}
          onValueChange={(next: string) => {
            onChange(next);
            setOpen(false);
          }}
        >
          {options.map((o) => (
            <MenuRadioItem key={o.value} value={o.value}>
              <span className="inline-flex w-4 shrink-0 justify-center text-fg-2">{o.icon}</span>
              <span className="truncate">{o.label}</span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </MenuRoot>
  );
};

