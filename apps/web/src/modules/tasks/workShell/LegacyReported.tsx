import React, { useMemo, useState } from 'react';
import { Flag, Plus } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { useAchilles } from '../../../store/AchillesContext';
import type { WorkSurface } from '../workSurface';
import { TaskListTable } from '../TaskListTable';
import { provenanceColumn } from '../taskProvenance';
import { LegacyReportIssueDialog } from './LegacyReportIssueDialog';
import { useWorkPrefs } from '../registryWork/useWorkPrefs';

/** Old "Reported by me" deep links stay readable in Work. */
export const LegacyReported: React.FC<WorkSurface> = (surface) => {
  const { customTypes } = useWorkPrefs().state;
  const { currentUser, getUserById, setSelectedTaskId, toggleTask, selectedTaskId } = useAchilles();
  const [reportOpen, setReportOpen] = useState(false);
  const focus = surface.teams.focus;
  const rows = useMemo(() => {
    const focused = focus ? surface.items.filter((task) => surface.inContext(task, focus)) : surface.items;
    return focused.filter((task) => task.reporterId === currentUser.id);
  }, [surface.items, surface.inContext, focus, currentUser.id]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <header className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3 md:px-6">
        <span className="grid h-9 w-9 place-items-center rounded-lg bg-muted text-fg-2" aria-hidden="true">
          <Flag className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-lg font-semibold tracking-[-0.01em] text-foreground">Reported by me</h1>
          <p className="text-xs text-fg-3">Requests and issues you reported, with their current state.</p>
        </div>
        <Button type="button" size="sm" onClick={() => setReportOpen(true)} className="h-8 max-md:h-11">
          <Plus className="h-4 w-4" />
          Report issue
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 pb-24 md:px-6">
        <TaskListTable
          customTypes={customTypes}
          ariaLabel="Reported by me"
          tasks={rows}
          projects={surface.projects}
          getUser={getUserById}
          selectedId={selectedTaskId}
          onOpen={(id) => {
            setSelectedTaskId(id);
            surface.open({ kind: 'item', id });
          }}
          onToggle={toggleTask}
          showDone={false}
          extraColumns={[provenanceColumn(surface.projects, getUserById)]}
          omitColumns={['assignee', 'points']}
          empty="Issues you report show up here, with where they stand."
        />
        <p className="mt-3 text-xs text-fg-3">{rows.length} reported items.</p>
      </div>
      <LegacyReportIssueDialog open={reportOpen} onOpenChange={setReportOpen} />
    </div>
  );
};
