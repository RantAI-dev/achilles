/** The toolbar above the formula bar. It shows the active cell and never takes the focus on a press. */
import { RemoveFormatting } from 'lucide-react';
import { useLayoutEffect } from 'react';
import { shortcutText } from '../../../docs/toolbarActions';
import { ToolbarButton, ToolbarTip } from '../../../docs/ToolbarButton';
import { useToolbarFocus } from '../../../docs/useToolbarFocus';
import { FilterToggle } from '../../filter/FilterToggle';
import type { Controller } from '../controller';
import { UndoButtons } from '../UndoButtons';
import { AlignControls } from './AlignControls';
import { BorderControl } from './BorderControl';
import { ColorControl } from './ColorControl';
import { FontMenu, SizeControl } from './FontControls';
import { MergeControl } from './MergeControl';
import { NumberControls } from './NumberControls';
import { clearFormatting } from './formatCommands';
import { TextToggles, WrapToggle } from './Toggles';
import { formatTarget } from './target';

const Divide = () => <span role="separator" aria-orientation="vertical" className="mx-1 h-5 w-px shrink-0 bg-border" />;

export function FormatToolbar({ controller }: { controller: Controller }) {
  const { ref, onFocus, onKeyDown } = useToolbarFocus();
  const target = formatTarget(controller);
  const { view, anchor } = target;
  const style = view.styleAt(anchor.row, anchor.col);

  // Taken away with the focus in it, as when the right to edit is lost: the grid takes the focus.
  useLayoutEffect(() => {
    const bar = ref.current!;
    return () => {
      if (bar.contains(document.activeElement)) controller.after.focusGrid = true;
    };
  }, [controller, ref]);

  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label="Cell formatting"
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      // Capture: an open tooltip takes Escape for itself on the way up.
      onKeyDownCapture={(event) => {
        if (event.key !== 'Escape' || !ref.current?.contains(event.target as Node)) return;
        event.preventDefault();
        controller.grid?.focus();
      }}
      // The focus stays where it is. A menu or a popover of the toolbar is drawn elsewhere and keeps its presses.
      onMouseDown={(event) => {
        if (ref.current?.contains(event.target as Node)) event.preventDefault();
      }}
      className="flex shrink-0 scroll-px-2 items-center gap-0.5 overflow-x-auto border-b border-border bg-background px-2 py-1"
    >
      <UndoButtons controller={controller} />
      <Divide />
      <NumberControls controller={controller} style={style} />
      <Divide />
      <FontMenu controller={controller} style={style} />
      <SizeControl controller={controller} style={style} />
      <Divide />
      <TextToggles controller={controller} style={style} />
      <ColorControl controller={controller} part="color" style={style} />
      <ColorControl controller={controller} part="fill" style={style} />
      <Divide />
      <BorderControl controller={controller} />
      <MergeControl controller={controller} target={target} />
      <Divide />
      <AlignControls controller={controller} style={style} />
      <WrapToggle controller={controller} style={style} />
      <Divide />
      <ToolbarTip label="Clear formatting" shortcut={shortcutText('Mod+\\')}>
        <ToolbarButton label="Clear formatting" icon={RemoveFormatting} onClick={() => clearFormatting(controller)} />
      </ToolbarTip>
      {controller.canFilter && (
        <>
          <Divide />
          <FilterToggle controller={controller} />
        </>
      )}
    </div>
  );
}
