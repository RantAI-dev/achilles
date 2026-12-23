import { cn } from '../../../../lib/cn';
import type { Controller } from './controller';

export function SheetTabs({ controller }: { controller: Controller }) {
  return (
    <div role="tablist" aria-label="Sheets" className="flex items-center gap-1 overflow-x-auto border-t border-border px-2 py-1">
      {controller.tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={tab.id === controller.sheetId}
          className={cn(
            'whitespace-nowrap rounded-md px-3 py-1 text-sm text-muted-foreground hover:bg-accent',
            tab.id === controller.sheetId && 'bg-secondary text-foreground',
          )}
          onClick={() => {
            controller.editing.commitAndMove('stay');
            controller.open(tab.id);
          }}
        >
          {tab.name}
        </button>
      ))}
    </div>
  );
}
