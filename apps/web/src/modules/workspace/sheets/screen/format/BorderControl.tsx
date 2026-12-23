/** Which borders, and with which line. The line is kept for the next use while the editor is open. */
import { Grid2x2 } from 'lucide-react';
import { useState } from 'react';
import { Button } from '../../../../../components/ui/button';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../../../../components/ui/popover';
import { ToolbarButton, ToolbarTip } from '../../../docs/ToolbarButton';
import type { BorderEdge } from '../../model/types';
import type { Controller } from '../controller';
import type { BorderChoice } from './borders';
import { ColorPicker } from './ColorPicker';
import { applyBorders } from './formatCommands';
import { useToolbarPopup } from './useToolbarPopup';

const CHOICES: [BorderChoice, string][] = [
  ['all', 'All borders'],
  ['inner', 'Inner borders'],
  ['horizontal', 'Horizontal borders'],
  ['vertical', 'Vertical borders'],
  ['outer', 'Outer borders'],
  ['top', 'Top border'],
  ['bottom', 'Bottom border'],
  ['left', 'Left border'],
  ['right', 'Right border'],
  ['none', 'No borders'],
];

const STYLES: [BorderEdge['style'], string, string][] = [
  ['thin', 'Thin line', '1px solid'],
  ['medium', 'Medium line', '2px solid'],
  ['thick', 'Thick line', '3px solid'],
  ['dashed', 'Dashed line', '1px dashed'],
  ['dotted', 'Dotted line', '1px dotted'],
  ['double', 'Double line', '3px double'],
];

const pens = new WeakMap<Controller, BorderEdge>();

function BorderForm({ controller, onChoose }: { controller: Controller; onChoose(choice: BorderChoice, pen: BorderEdge): void }) {
  const [pen, setPen] = useState<BorderEdge>(() => pens.get(controller) ?? { style: 'thin' });
  const keep = (next: BorderEdge) => {
    pens.set(controller, next);
    setPen(next);
  };
  return (
    <div className="flex max-h-[var(--available-height)] w-56 flex-col gap-2 overflow-y-auto">
      <div className="grid grid-cols-2 gap-1">
        {CHOICES.map(([choice, label]) => (
          <Button key={choice} variant="ghost" size="sm" className="justify-start" onClick={() => onChoose(choice, pen)}>
            {label}
          </Button>
        ))}
      </div>
      <div role="group" aria-label="Line style" className="grid grid-cols-3 gap-1">
        {STYLES.map(([style, label, line]) => (
          <Button
            key={style}
            variant="ghost"
            size="sm"
            aria-label={label}
            title={label}
            aria-pressed={pen.style === style}
            className="aria-pressed:bg-accent"
            onClick={() => keep({ ...pen, style })}
          >
            <span aria-hidden="true" className="block w-full" style={{ borderTop: `${line} currentColor` }} />
          </Button>
        ))}
      </div>
      <div role="group" aria-label="Line colour">
        <ColorPicker current={pen.color} onPick={(color) => keep(color ? { style: pen.style, color } : { style: pen.style })} />
      </div>
    </div>
  );
}

export function BorderControl({ controller }: { controller: Controller }) {
  const popup = useToolbarPopup(controller);
  return (
    <PopoverRoot open={popup.open} onOpenChange={popup.onOpenChange} onOpenChangeComplete={popup.onOpenChangeComplete}>
      <ToolbarTip label="Borders">
        <PopoverTrigger render={<ToolbarButton label="Borders" icon={Grid2x2} />} />
      </ToolbarTip>
      <PopoverContent side="bottom" align="start" aria-label="Borders">
        <BorderForm
          controller={controller}
          onChoose={(choice, pen) => {
            applyBorders(controller, choice, pen);
            popup.close();
          }}
        />
      </PopoverContent>
    </PopoverRoot>
  );
}
