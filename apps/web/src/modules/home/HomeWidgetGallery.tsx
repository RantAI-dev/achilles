import React, { useState } from 'react';
import { ArrowUp, Bot, Check, ChevronDown, Plus } from 'lucide-react';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { cn } from '../../lib/cn';
import { WIDGETS, WIDGET_IDS, type PlacedWidget, type WidgetId } from './homeLayout';

const APPS = ['All', ...new Set(WIDGET_IDS.map((id) => WIDGETS[id].app))];

/** A still picture of the Copilot box: the real one owns focus and the draft, so it is not reused here. */
export const ComposerPreview: React.FC = () => (
  <div className="grid gap-2.5">
    <div className="rounded-2xl bg-card p-3 shadow-[0_0_0_1px_var(--border)]">
      <div className="h-6 text-[14px] text-fg-3">Ask Copilot anything, or tell it what to do…</div>
      <div className="mt-2 flex items-center gap-1.5 text-[13px] text-fg-2">
        <Bot className="h-4 w-4" />
        All projects
        <ChevronDown className="h-3.5 w-3.5" />
        <span className="flex-1" />
        <span className="grid size-8 place-items-center rounded-full bg-muted">
          <ArrowUp className="h-4 w-4" />
        </span>
      </div>
    </div>
    <div className="flex gap-2">
      {['Summarize my unread inbox', 'Review pending approvals', 'Check my overdue tasks'].map((s) => (
        <span key={s} className="truncate rounded-full bg-muted px-3 py-1.5 text-[13px] text-fg-2">
          {s}
        </span>
      ))}
    </div>
  </div>
);

export const HomeWidgetGallery: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  layout: PlacedWidget[];
  onAdd: (id: WidgetId) => void;
  /** Draws a widget as it looks on Home, for the preview. */
  renderPreview: (w: PlacedWidget) => React.ReactNode;
}> = ({ open, onOpenChange, layout, onAdd, renderPreview }) => {
  const [app, setApp] = useState('All');
  const on = new Set(layout.map((w) => w.id));
  const shown = WIDGET_IDS.filter((id) => app === 'All' || WIDGETS[id].app === app);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Add widget" className="flex max-h-[calc(100dvh-96px)] max-w-[880px] flex-col rounded-2xl">
        <div role="group" aria-label="Filter by app" className="flex flex-wrap gap-1 px-5 pb-3 pt-3">
          {APPS.map((a) => (
            <button
              key={a}
              type="button"
              aria-pressed={a === app}
              onClick={() => setApp(a)}
              className={cn(
                'h-7 cursor-pointer rounded-[7px] px-2.5 text-[13px] outline-none transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:ring-2 focus-visible:ring-ring',
                a === app ? 'bg-muted font-medium text-foreground' : 'text-fg-2 hover:bg-hover hover:text-foreground'
              )}
            >
              {a}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-3 gap-3.5 overflow-y-auto px-5 pb-5 pt-1 max-[720px]:grid-cols-2">
          {shown.map((id) => {
            const spec = WIDGETS[id];
            const added = on.has(id);
            const size = spec.defaultSize === 'f' ? 'l' : spec.defaultSize;
            return (
              // A div, not a button: the preview inside holds the widget's own buttons.
              <div
                key={id}
                role="button"
                tabIndex={added ? -1 : 0}
                aria-disabled={added || undefined}
                aria-label={added ? `${spec.name}, already on Home` : `Add ${spec.name}`}
                onClick={() => !added && onAdd(id)}
                onKeyDown={(e) => {
                  if (added || (e.key !== 'Enter' && e.key !== ' ')) return;
                  e.preventDefault();
                  onAdd(id);
                }}
                className="group/g cursor-pointer rounded-xl p-1.5 text-left outline-none transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-default aria-disabled:hover:bg-transparent"
              >
                <span
                  className={cn(
                    'relative block h-[150px] overflow-hidden rounded-[10px] bg-background shadow-[inset_0_0_0_1px_var(--border)]',
                    'after:absolute after:inset-x-0 after:bottom-0 after:h-10 after:bg-gradient-to-b after:from-transparent after:to-background',
                    added && 'opacity-55'
                  )}
                >
                  <span inert aria-hidden="true" className="pointer-events-none absolute left-3.5 top-3 block w-[calc(200%-56px)] origin-top-left scale-50">
                    {renderPreview({ id, size })}
                  </span>
                </span>
                <span className="mx-1 mt-2 flex items-center gap-1.5 text-[13.5px] font-medium text-foreground">
                  {spec.name}
                  <span className="flex-1" />
                  {added ? (
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-fg-3">
                      <Check className="h-[13px] w-[13px]" />
                      On Home
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-0.5 text-[12.5px] font-medium text-fg-2 opacity-0 transition-opacity duration-150 group-hover/g:opacity-100 group-focus-visible/g:opacity-100">
                      <Plus className="h-[13px] w-[13px]" />
                      Add
                    </span>
                  )}
                </span>
                <span className="mx-1 mb-0.5 mt-px block text-[12.5px] text-fg-3">{spec.app}</span>
              </div>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
};
