/* A toolbar button that opens a list of which one is chosen. */
import { ChevronDown } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../../../components/ui/menu';
import { cn } from '../../../../lib/cn';
import { TOOLBAR_BUTTON, ToolbarTip } from '../../docs/ToolbarButton';

interface Props {
  label: string;
  /** What the button says. */
  shown: string;
  value: string;
  options: readonly (readonly [value: string, name: string])[];
  onPick: (value: string) => void;
}

export function Pick({ label, shown, value, options, onPick }: Props) {
  return (
    <MenuRoot>
      <ToolbarTip label={label}>
        <MenuTrigger render={<Button variant="ghost" size="sm" aria-label={`${label}: ${shown}`} className={cn(TOOLBAR_BUTTON, 'gap-1 px-2')} />}>
          <span className="max-w-24 truncate">{shown}</span>
          <ChevronDown aria-hidden="true" className="size-3.5 opacity-60" />
        </MenuTrigger>
      </ToolbarTip>
      <MenuContent side="bottom" align="start" aria-label={label} className="max-h-80 overflow-y-auto">
        {/* A press in here leaves an open text open. */}
        <div data-keeps-text="">
          <MenuRadioGroup value={value} onValueChange={(next) => onPick(next as string)}>
            {options.map(([option, name]) => (
              <MenuRadioItem key={option} value={option} closeOnClick>
                {name}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </div>
      </MenuContent>
    </MenuRoot>
  );
}
