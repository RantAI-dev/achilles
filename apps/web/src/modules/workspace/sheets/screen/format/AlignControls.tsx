/** Where the text stands in its cell. A second press of the one that is on takes it off. */
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  AlignVerticalJustifyCenter,
  AlignVerticalJustifyEnd,
  AlignVerticalJustifyStart,
} from 'lucide-react';
import { ToolbarButton, ToolbarTip } from '../../../docs/ToolbarButton';
import type { SheetStyle } from '../../model/types';
import type { Controller } from '../controller';
import { applyStyle } from './formatCommands';

const ACROSS = [
  { value: 'left', label: 'Align left', icon: AlignLeft },
  { value: 'center', label: 'Align centre', icon: AlignCenter },
  { value: 'right', label: 'Align right', icon: AlignRight },
] as const;

const DOWN = [
  { value: 'top', label: 'Align top', icon: AlignVerticalJustifyStart },
  { value: 'middle', label: 'Align middle', icon: AlignVerticalJustifyCenter },
  { value: 'bottom', label: 'Align bottom', icon: AlignVerticalJustifyEnd },
] as const;

export function AlignControls({ controller, style }: { controller: Controller; style: SheetStyle | undefined }) {
  return (
    <>
      {ACROSS.map(({ value, label, icon }) => (
        <ToolbarTip key={value} label={label}>
          <ToolbarButton
            label={label}
            icon={icon}
            aria-pressed={style?.align === value}
            onClick={() => applyStyle(controller, { align: style?.align === value ? null : value })}
          />
        </ToolbarTip>
      ))}
      {DOWN.map(({ value, label, icon }) => (
        <ToolbarTip key={value} label={label}>
          <ToolbarButton
            label={label}
            icon={icon}
            aria-pressed={style?.vAlign === value}
            onClick={() => applyStyle(controller, { vAlign: style?.vAlign === value ? null : value })}
          />
        </ToolbarTip>
      ))}
    </>
  );
}
