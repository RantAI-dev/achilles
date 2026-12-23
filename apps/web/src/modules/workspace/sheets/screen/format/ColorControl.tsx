/** A button that opens the colours for one thing of the style. */
import { Baseline, PaintBucket, type LucideIcon } from 'lucide-react';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../../../../components/ui/popover';
import { ToolbarButton, ToolbarTip } from '../../../docs/ToolbarButton';
import type { SheetStyle } from '../../model/types';
import type { Controller } from '../controller';
import { ColorPicker } from './ColorPicker';
import { applyStyle } from './formatCommands';
import { useToolbarPopup } from './useToolbarPopup';

const KINDS: Record<'color' | 'fill', { label: string; icon: LucideIcon }> = {
  color: { label: 'Text colour', icon: Baseline },
  fill: { label: 'Fill colour', icon: PaintBucket },
};

export function ColorControl({ controller, part, style }: { controller: Controller; part: 'color' | 'fill'; style: SheetStyle | undefined }) {
  const popup = useToolbarPopup(controller);
  const { label, icon } = KINDS[part];
  const current = style?.[part];
  return (
    <PopoverRoot open={popup.open} onOpenChange={popup.onOpenChange} onOpenChangeComplete={popup.onOpenChangeComplete}>
      <ToolbarTip label={label}>
        <PopoverTrigger
          render={
            <ToolbarButton
              label={label}
              icon={icon}
              // The colour of the active cell, as a line under the icon. Not a shadow: the focus ring is one.
              className="border-b-[3px] border-transparent"
              style={current ? { borderBottomColor: current } : undefined}
            />
          }
        />
      </ToolbarTip>
      <PopoverContent side="bottom" align="start" aria-label={label}>
        <ColorPicker
          current={current}
          onPick={(color) => {
            applyStyle(controller, { [part]: color });
            popup.close();
          }}
        />
      </PopoverContent>
    </PopoverRoot>
  );
}
