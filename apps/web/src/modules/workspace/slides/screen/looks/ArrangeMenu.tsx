/* The arrange menu of the toolbar, and its entries for the context menu of a box. */
import { Layers } from 'lucide-react';
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from '../../../../../components/ui/menu';
import { shortcutText } from '../../../docs/toolbarActions';
import { ToolbarButton, ToolbarTip } from '../../../docs/ToolbarButton';
import type { Arranging } from './arranging';

const ORDER = [
  ['front', 'Bring to front', 'Mod+Shift+ArrowUp'],
  ['forward', 'Bring forward', 'Mod+ArrowUp'],
  ['backward', 'Send backward', 'Mod+ArrowDown'],
  ['back', 'Send to back', 'Mod+Shift+ArrowDown'],
] as const;
const ALIGN = [
  ['left', 'Align left'], ['center', 'Align centre'], ['right', 'Align right'],
  ['top', 'Align top'], ['middle', 'Align middle'], ['bottom', 'Align bottom'],
] as const;
const AXES = [['x', 'across', 'horizontally'], ['y', 'down', 'vertically']] as const;

export function ArrangeItems({ arrange }: { arrange: Arranging }) {
  return (
    <>
      {ORDER.map(([how, name, keys]) => (
        <MenuItem key={how} aria-label={name} onClick={() => arrange.order(how)}>
          <span className="flex-1">{name}</span>
          <span aria-hidden="true" className="text-xs text-muted-foreground">{shortcutText(keys)}</span>
        </MenuItem>
      ))}
      <MenuSeparator />
      {ALIGN.map(([how, name]) => (
        <MenuItem key={how} onClick={() => arrange.align(how)}>
          {name}
        </MenuItem>
      ))}
      <MenuSeparator />
      {AXES.map(([axis, name]) => (
        <MenuItem key={axis} disabled={!arrange.can.space} onClick={() => arrange.space(axis)}>
          {`Space evenly ${name}`}
        </MenuItem>
      ))}
      {AXES.map(([axis, , name]) => (
        <MenuItem key={axis} onClick={() => arrange.centre(axis)}>
          {`Centre on slide ${name}`}
        </MenuItem>
      ))}
      <MenuSeparator />
      <MenuItem disabled={!arrange.can.group} onClick={arrange.group}>
        Group
      </MenuItem>
      <MenuItem disabled={!arrange.can.ungroup} onClick={arrange.ungroup}>
        Ungroup
      </MenuItem>
    </>
  );
}

export function ArrangeMenu({ arrange }: { arrange: Arranging }) {
  return (
    <MenuRoot>
      <ToolbarTip label="Arrange">
        <MenuTrigger render={<ToolbarButton label="Arrange" icon={Layers} />} />
      </ToolbarTip>
      <MenuContent side="bottom" align="start" aria-label="Arrange" className="max-h-80 overflow-y-auto">
        <ArrangeItems arrange={arrange} />
      </MenuContent>
    </MenuRoot>
  );
}
