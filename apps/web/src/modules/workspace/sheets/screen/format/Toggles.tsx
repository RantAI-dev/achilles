/** The buttons that switch one thing of the style on and off. */
import { Bold, Italic, Strikethrough, Underline, WrapText } from 'lucide-react';
import { shortcutText } from '../../../docs/toolbarActions';
import { ToolbarButton, ToolbarTip } from '../../../docs/ToolbarButton';
import type { SheetStyle } from '../../model/types';
import { toggleStyle } from '../cellCommands';
import type { Controller } from '../controller';

const TEXT = [
  { name: 'bold', label: 'Bold', icon: Bold, keys: 'Mod+B' },
  { name: 'italic', label: 'Italic', icon: Italic, keys: 'Mod+I' },
  { name: 'underline', label: 'Underline', icon: Underline, keys: 'Mod+U' },
  { name: 'strike', label: 'Strikethrough', icon: Strikethrough, keys: 'Mod+Shift+X' },
] as const;

interface ToggleProps {
  controller: Controller;
  style: SheetStyle | undefined;
}

export function TextToggles({ controller, style }: ToggleProps) {
  return TEXT.map(({ name, label, icon, keys }) => (
    <ToolbarTip key={name} label={label} shortcut={shortcutText(keys)}>
      <ToolbarButton label={label} icon={icon} aria-pressed={style?.[name] === true} onClick={() => toggleStyle(controller, name)} />
    </ToolbarTip>
  ));
}

export function WrapToggle({ controller, style }: ToggleProps) {
  return (
    <ToolbarTip label="Wrap text">
      <ToolbarButton label="Wrap text" icon={WrapText} aria-pressed={style?.wrap === true} onClick={() => toggleStyle(controller, 'wrap')} />
    </ToolbarTip>
  );
}
