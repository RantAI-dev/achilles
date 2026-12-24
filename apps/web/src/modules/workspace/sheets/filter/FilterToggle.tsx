/** The toolbar button that puts a filter on the sheet and takes it away. */
import { Funnel } from 'lucide-react';
import { shortcutText } from '../../docs/toolbarActions';
import { ToolbarButton, ToolbarTip } from '../../docs/ToolbarButton';
import type { Controller } from '../screen/controller';
import { toggleFilter } from './toggle';

export function FilterToggle({ controller }: { controller: Controller }) {
  return (
    <ToolbarTip label="Filter" shortcut={shortcutText('Mod+Shift+L')}>
      <ToolbarButton label="Filter" icon={Funnel} aria-pressed={controller.view().filter() !== null} onClick={() => toggleFilter(controller)} />
    </ToolbarTip>
  );
}
