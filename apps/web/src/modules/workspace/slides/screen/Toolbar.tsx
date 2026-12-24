/* The toolbar over the slide. A reader has only what looks: zoom, print and present. */
import { MessageSquarePlus, PanelRight, Play, Presentation, Printer, Redo2, Undo2 } from 'lucide-react';
import { shortcutText } from '../../docs/toolbarActions';
import { ToolbarButton, ToolbarTip } from '../../docs/ToolbarButton';
import { useToolbarFocus } from '../../docs/useToolbarFocus';
import type { BodyPlace, DeckModel } from '../model/deckModel';
import type { ImageUrl } from '../stage/pictures';
import type { TextEditorHandle } from '../text/TextEditor';
import { InsertMenus } from './InsertMenus';
import type { Tool } from './insert';
import { Pick } from './Pick';
import type { Zoom } from './SlideCanvas';
import { TextTools } from './TextTools';

interface Props {
  model: DeckModel;
  imageUrl: ImageUrl;
  editable: boolean;
  tool: Tool | null;
  /** The open text and where it is. */
  text: { handle: TextEditorHandle; place: BodyPlace } | null;
  zoom: Zoom;
  onZoom: (zoom: Zoom) => void;
  onUndo: () => void;
  onRedo: () => void;
  onAddSlide: (layout?: string) => void;
  onPick: (tool: Tool, byKey: boolean) => void;
  onPrint: () => void;
  onPresent: (from: 'first' | 'open', button: HTMLElement) => void;
  /** Absent for who may not comment. */
  onComment?: () => void;
  /** Opens the panel where it is not beside the slide. */
  onPanel?: () => void;
}

const ZOOMS: Zoom[] = ['fit', 0.5, 0.75, 1, 1.5, 2];
const zoomName = (zoom: Zoom) => (zoom === 'fit' ? 'Fit' : `${zoom * 100}%`);

const Divide = () => <span role="separator" aria-orientation="vertical" className="mx-1 h-5 w-px shrink-0 bg-border" />;

export function Toolbar(props: Props) {
  const { model, editable, text, zoom, onZoom } = props;
  const { ref, onFocus, onKeyDown } = useToolbarFocus();
  const rules = text && model.textRules(text.place);
  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label={editable ? 'Slide editing' : 'Slide view'}
      data-keeps-text=""
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      onKeyDownCapture={(event) => {
        if (event.key !== 'Escape' || !text || !ref.current?.contains(event.target as Node)) return;
        event.preventDefault();
        text.handle.focus();
      }}
      // The selection of an open text goes when the focus does, so a press must not move it.
      onMouseDown={(event) => {
        if (text && ref.current?.contains(event.target as Node)) event.preventDefault();
      }}
      className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-border px-2 py-1"
    >
      {editable && (
        <>
          <ToolbarTip label="Undo" shortcut={shortcutText('Mod+Z')}>
            <ToolbarButton label="Undo" icon={Undo2} aria-disabled={!model.history.canUndo} onClick={props.onUndo} />
          </ToolbarTip>
          <ToolbarTip label="Redo" shortcut={shortcutText('Mod+Y')}>
            <ToolbarButton label="Redo" icon={Redo2} aria-disabled={!model.history.canRedo} onClick={props.onRedo} />
          </ToolbarTip>
          <Divide />
          <InsertMenus model={model} imageUrl={props.imageUrl} tool={props.tool} onAddSlide={props.onAddSlide} onPick={props.onPick} />
          <Divide />
          {text && rules && (
            <>
              <TextTools handle={text.handle} rules={rules} />
              <Divide />
            </>
          )}
        </>
      )}
      {props.onComment && (
        <ToolbarTip label="Comment" shortcut={shortcutText('Mod+Alt+M')}>
          <ToolbarButton label="Comment" icon={MessageSquarePlus} onClick={props.onComment} />
        </ToolbarTip>
      )}
      <span className="flex-1" />
      {props.onPanel && (
        <ToolbarTip label="Side panel">
          <ToolbarButton label="Side panel" icon={PanelRight} onClick={props.onPanel} />
        </ToolbarTip>
      )}
      <Pick
        label="Zoom"
        shown={zoomName(zoom)}
        value={String(zoom)}
        options={ZOOMS.map((value) => [String(value), zoomName(value)])}
        onPick={(value) => onZoom(value === 'fit' ? 'fit' : (Number(value) as Zoom))}
      />
      <ToolbarTip label="Print" shortcut={shortcutText('Mod+P')}>
        <ToolbarButton label="Print" icon={Printer} onClick={props.onPrint} />
      </ToolbarTip>
      <ToolbarTip label="Present from the first slide" shortcut="F5">
        <ToolbarButton label="Present from the first slide" icon={Presentation} onClick={(event) => props.onPresent('first', event.currentTarget)} />
      </ToolbarTip>
      <ToolbarTip label="Present" shortcut={shortcutText('Mod+Shift+F5')}>
        <ToolbarButton label="Present" icon={Play} onClick={(event) => props.onPresent('open', event.currentTarget)} />
      </ToolbarTip>
    </div>
  );
}
