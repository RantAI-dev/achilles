/* What the toolbar adds: slides by layout, text boxes, shapes and lines. */
import type { MouseEvent } from 'react';
import { ChevronDown, Plus, Shapes, Slash, Type } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../../../components/ui/menu';
import { cn } from '../../../../lib/cn';
import { TOOLBAR_BUTTON, ToolbarButton, ToolbarTip } from '../../docs/ToolbarButton';
import type { DeckModel, LayoutEntry } from '../model/deckModel';
import { LINE_NAMES, SHAPE_NAMES } from '../model/shapes';
import { lineShape } from '../stage/lines';
import type { ImageUrl } from '../stage/pictures';
import { shapePath } from '../stage/shapes/shapePath';
import { Thumbnail } from '../stage/Thumbnail';
import type { Tool } from './insert';

interface Props {
  model: DeckModel;
  imageUrl: ImageUrl;
  tool: Tool | null;
  onAddSlide: (layout?: string) => void;
  /** `byKey`: without a pointer there is nothing to draw with. */
  onPick: (tool: Tool, byKey: boolean) => void;
}

const byKey = (event?: MouseEvent) => event?.detail === 0;

/** `round2SameRect` as "Round 2 same rect". */
export function shapeWords(geom: string): string {
  const words = geom.replace(/([a-z])([A-Z0-9])/g, '$1 $2').replace(/([0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words[0].toUpperCase() + words.slice(1);
}

function More({ label, icon: Icon, pressed, narrow }: { label: string; icon: typeof Plus; pressed?: boolean; narrow?: boolean }) {
  return (
    <ToolbarTip label={label}>
      <MenuTrigger render={<Button variant="ghost" size="sm" aria-label={label} aria-pressed={pressed} className={cn(TOOLBAR_BUTTON, narrow ? 'w-5 px-0' : 'gap-0.5 px-1.5')} />}>
        <Icon aria-hidden="true" className={narrow ? 'size-3.5' : 'size-4'} />
        {!narrow && <ChevronDown aria-hidden="true" className="size-3 opacity-60" />}
      </MenuTrigger>
    </ToolbarTip>
  );
}

function Outlines({ label, names, path, onPick }: { label: string; names: readonly string[]; path: (geom: string) => string; onPick: (geom: string, event?: MouseEvent) => void }) {
  return (
    <MenuContent side="bottom" align="start" aria-label={label} className="max-h-80 w-72 overflow-y-auto">
      <div className="grid grid-cols-8 gap-0.5">
        {names.map((geom) => (
          <MenuItem key={geom} aria-label={shapeWords(geom)} className="justify-center p-1" onClick={(event?: MouseEvent) => onPick(geom, event)}>
            <svg aria-hidden="true" viewBox="-1 -1 22 22" className="size-6 shrink-0 fill-none stroke-current">
              <path d={path(geom)} />
            </svg>
          </MenuItem>
        ))}
      </div>
    </MenuContent>
  );
}

/** A layout as it is chosen: its picture and its name. */
export function LayoutFace({ model, imageUrl, layout }: { model: DeckModel; imageUrl: ImageUrl; layout: LayoutEntry }) {
  const page = model.page(layout.id);
  return (
    <>
      <span className="block border border-border bg-card">{page && <Thumbnail page={page} width={112} imageUrl={imageUrl} prompts />}</span>
      <span className="text-xs">{layout.name ?? 'Layout'}</span>
    </>
  );
}

export function InsertMenus({ model, imageUrl, tool, onAddSlide, onPick }: Props) {
  return (
    <>
      <ToolbarTip label="New slide">
        <ToolbarButton label="New slide" icon={Plus} onClick={() => onAddSlide()} />
      </ToolbarTip>
      <MenuRoot>
        <More label="New slide with a layout" icon={ChevronDown} narrow />
        <MenuContent side="bottom" align="start" aria-label="Layouts" className="max-h-80 overflow-y-auto">
          <div className="grid grid-cols-2 gap-1">
            {model.layouts().map((layout) => (
              <MenuItem key={layout.id} className="flex-col gap-1 p-1.5" onClick={() => onAddSlide(layout.id)}>
                <LayoutFace model={model} imageUrl={imageUrl} layout={layout} />
              </MenuItem>
            ))}
          </div>
        </MenuContent>
      </MenuRoot>
      <ToolbarTip label="Text box">
        <ToolbarButton label="Text box" icon={Type} aria-pressed={tool?.kind === 'text'} onClick={(event) => onPick({ kind: 'text' }, byKey(event))} />
      </ToolbarTip>
      <MenuRoot>
        <More label="Shape" icon={Shapes} pressed={tool?.kind === 'shape'} />
        <Outlines
          label="Shapes"
          names={[...SHAPE_NAMES]}
          path={(geom) => shapePath(geom, 20, 20, null).d}
          onPick={(geom, event) => onPick({ kind: 'shape', geom }, byKey(event))}
        />
      </MenuRoot>
      <MenuRoot>
        <More label="Line" icon={Slash} pressed={tool?.kind === 'line'} />
        <Outlines
          label="Lines"
          names={[...LINE_NAMES]}
          path={(geom) => lineShape(geom, 20, 20, null, ['none', 'none'], 1).full}
          onPick={(geom, event) => onPick({ kind: 'line', geom }, byKey(event))}
        />
      </MenuRoot>
    </>
  );
}
