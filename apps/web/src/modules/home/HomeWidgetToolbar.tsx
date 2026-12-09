import React from 'react';
import { GripVertical, Minus } from 'lucide-react';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import { SIZE_HINT, SIZE_LABEL, WIDGETS, type PlacedWidget, type WidgetSize } from './homeLayout';

/** The small bar on a widget in edit mode: grip, size, remove. */
export const HomeWidgetToolbar: React.FC<{
  widget: PlacedWidget;
  lifted: boolean;
  onGripKey: (e: React.KeyboardEvent) => void;
  onResize: (size: WidgetSize) => void;
  onRemove: () => void;
}> = ({ widget: w, lifted, onGripKey, onResize, onRemove }) => {
  const spec = WIDGETS[w.id];
  return (
    <div
      role="toolbar"
      aria-label={spec.name}
      className={cn(
        'absolute -right-1.5 -top-1 z-10 flex items-center gap-1 rounded-[10px] bg-popover p-[3px] shadow-[0_0_0_1px_var(--border),0_4px_12px_-4px_rgb(16_24_64/0.14)]',
        'opacity-0 transition-opacity duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover/wg:opacity-100 group-focus-within/wg:opacity-100 [@media(hover:none)]:opacity-100',
        lifted && 'opacity-100'
      )}
    >
      <Tooltip content="Drag to move · arrow keys" side="top">
        <button
          type="button"
          data-grip
          aria-label={`Move ${spec.name}`}
          onKeyDown={onGripKey}
          className="grid size-[26px] cursor-grab place-items-center rounded-[7px] text-fg-2 outline-none transition-colors duration-150 hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <GripVertical className="h-[15px] w-[15px]" />
        </button>
      </Tooltip>
      {spec.sizes.length > 1 && (
        <div role="group" aria-label="Size" className="flex h-[26px] gap-px rounded-[7px] bg-muted p-0.5">
          {spec.sizes.map((s) => (
            <Tooltip key={s} content={SIZE_HINT[s]} side="top">
              <button
                type="button"
                aria-pressed={w.size === s}
                aria-label={`Size ${SIZE_LABEL[s]}`}
                onClick={() => w.size !== s && onResize(s)}
                className={cn(
                  'h-[22px] min-w-6 cursor-pointer rounded-[5px] px-1.5 text-xs font-medium outline-none transition-[background-color,color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-ring',
                  w.size === s ? 'bg-card text-foreground shadow-[0_1px_2px_rgb(16_24_40/0.1)]' : 'text-fg-2 hover:text-foreground'
                )}
              >
                {SIZE_LABEL[s]}
              </button>
            </Tooltip>
          ))}
        </div>
      )}
      <span aria-hidden="true" className="mx-px h-4 w-px bg-border" />
      <Tooltip content="Remove" side="top">
        <button
          type="button"
          aria-label={`Remove ${spec.name}`}
          onClick={onRemove}
          className="cal-tone-red grid size-[26px] cursor-pointer place-items-center rounded-[7px] text-fg-2 outline-none transition-[background-color,color,transform] duration-150 hover:bg-[var(--ce-bg)] hover:text-[var(--ce-text)] active:scale-[0.92] focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Minus className="h-[15px] w-[15px]" />
        </button>
      </Tooltip>
    </div>
  );
};
