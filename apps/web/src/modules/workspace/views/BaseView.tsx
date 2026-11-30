import React, { useState } from 'react';
import NumberFlow from '@number-flow/react';
import { Drawer } from 'vaul';
import {
  BarChart3,
  Check,
  Kanban,
  Plus,
  Sparkles,
  Table2,
  X,
} from 'lucide-react';
import { useAchilles } from '../../../store/AchillesContext';
import type { BaseRecord, BaseStage, WorkspaceAsset } from '../../../types/achilles';
import { Button } from '../../../components/ui/button';
import { Select, type SelectOption } from '../../../components/ui/select';
import { UserAvatar } from '../../../components/ui/UserAvatar';

const STAGES: BaseStage[] = ['Backlog', 'In Progress', 'Review', 'Done'];
const STAGE_OPTIONS: SelectOption<BaseStage>[] = STAGES.map((st) => ({
  value: st,
  label: st,
}));

export const BaseView: React.FC<{ asset: WorkspaceAsset }> = ({ asset }) => {
  const { baseRecords, updateBaseRecordStage, runAiFillOnBase, addBaseRecord, getUserById } = useAchilles();
  const [view, setView] = useState<'table' | 'board' | 'dashboard'>('table');
  const [selectedRecord, setSelectedRecord] = useState<BaseRecord | null>(null);
  const [addingRow, setAddingRow] = useState(false);
  const [newRowTitle, setNewRowTitle] = useState('');
  const [newRowDept, setNewRowDept] = useState('Product');

  const tableId = asset.id;
  const rows = baseRecords.filter((r) => r.tableId === tableId);
  const unfilledCount = rows.filter((r) => !r.aiFilled).length;
  const doneCount = rows.filter((r) => r.stage === 'Done').length;
  const p0Count = rows.filter((r) => r.priority === 'P0').length;
  const enrichedCount = rows.filter((r) => r.aiFilled).length;

  const handleAddRow = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRowTitle.trim()) return;
    addBaseRecord(tableId, newRowTitle.trim(), newRowDept.trim() || 'Product');
    setNewRowTitle('');
    setAddingRow(false);
  };

  return (
    <div className="flex-1 flex flex-col bg-background overflow-hidden relative">
      {/* Minimalist Toolbar */}
      <div className="px-6 py-2.5 border-b border-border bg-card flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 rounded-md bg-muted/60 p-0.5">
          {(
            [
              { id: 'table', label: 'Table', Icon: Table2 },
              { id: 'board', label: 'Board', Icon: Kanban },
              { id: 'dashboard', label: 'Dashboard', Icon: BarChart3 },
            ] as const
          ).map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setView(id)}
              className={`inline-flex items-center gap-1.5 rounded-[5px] px-3 py-1.5 text-sm font-medium transition-colors duration-150 cursor-pointer active:scale-[0.97] ${
                view === id
                  ? 'bg-background text-primary shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Icon className="h-4 w-4" />
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setAddingRow((v) => !v)}
          >
            <Plus className="h-4 w-4" />
            Add Row
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={unfilledCount === 0}
            onClick={() => runAiFillOnBase(tableId)}
            className={
              unfilledCount === 0
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 opacity-100'
                : 'text-muted-foreground hover:text-foreground'
            }
          >
            {unfilledCount === 0 ? <Check className="h-4 w-4" /> : <Sparkles className="h-4 w-4 text-primary" />}
            {unfilledCount === 0 ? 'Summarized' : `AI Summarize (${unfilledCount})`}
          </Button>
        </div>
      </div>

      {/* Inline Add Row Bar */}
      {addingRow && (
        <form
          onSubmit={handleAddRow}
          className="px-6 py-2.5 border-b border-border bg-muted/30 flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0"
        >
          <input
            type="text"
            autoFocus
            value={newRowTitle}
            onChange={(e) => setNewRowTitle(e.target.value)}
            placeholder="Record title..."
            className="flex-1 min-w-[200px] h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
          />
          <input
            type="text"
            value={newRowDept}
            onChange={(e) => setNewRowDept(e.target.value)}
            placeholder="Department"
            className="w-40 h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
          />
          <Button type="submit" size="sm">
            Save Row
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setAddingRow(false);
              setNewRowTitle('');
            }}
          >
            Cancel
          </Button>
        </form>
      )}

      {/* View Content */}
      <div className="flex-1 overflow-auto p-6 pb-24">
        {view === 'table' && (
          <div className="rounded-lg border border-border bg-card overflow-x-auto">
            <table className="w-full text-left text-sm min-w-[780px]">
              <thead>
                <tr className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground">
                  <th className="py-2.5 px-4 font-medium">Title</th>
                  <th className="py-2.5 px-3 font-medium">Owner</th>
                  <th className="py-2.5 px-3 font-medium">Department</th>
                  <th className="py-2.5 px-3 font-medium">Stage</th>
                  <th className="py-2.5 px-3 font-medium">Priority</th>
                  <th className="py-2.5 px-3 font-medium">
                    <span className="inline-flex items-center gap-1 text-foreground/85">
                      <Sparkles className="h-3.5 w-3.5 text-primary" />
                      Summary
                    </span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-12 text-center text-sm text-muted-foreground">
                      No rows yet. Click &ldquo;Add Row&rdquo; above to get started.
                    </td>
                  </tr>
                ) : (
                  rows.map((rec) => {
                    const owner = getUserById(rec.ownerId);
                    return (
                      <tr
                        key={rec.id}
                        onClick={() => setSelectedRecord(rec)}
                        className="hover:bg-muted/35 cursor-pointer transition-colors"
                      >
                        <td className="py-3 px-4 font-medium text-foreground max-w-xs">
                          {rec.title}
                        </td>
                        <td className="py-3 px-3">
                          <div className="flex items-center gap-2">
                            <UserAvatar user={owner} size="xs" />
                            <span className="text-foreground/85">{owner.name.split(' ')[0]}</span>
                          </div>
                        </td>
                        <td className="py-3 px-3 text-muted-foreground">{rec.department}</td>
                        <td className="py-3 px-3" onClick={(e) => e.stopPropagation()}>
                          <Select
                            size="sm"
                            value={rec.stage}
                            onValueChange={(next) => updateBaseRecordStage(rec.id, next)}
                            options={STAGE_OPTIONS}
                            aria-label={`Stage for ${rec.title}`}
                            className="w-32"
                          />
                        </td>
                        <td className="py-3 px-3">
                          <span
                            className={`rounded px-2 py-0.5 text-xs font-mono font-semibold tabular-nums ${
                              rec.priority === 'P0'
                                ? 'border border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                                : 'border border-border bg-muted/60 text-muted-foreground'
                            }`}
                          >
                            {rec.priority}
                          </span>
                        </td>
                        <td className="py-3 px-3 max-w-sm">
                          {rec.aiFilled ? (
                            <p className="text-xs text-foreground/85 truncate">
                              {rec.aiFieldSummary}
                            </p>
                          ) : (
                            <span className="text-xs text-muted-foreground/75">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {view === 'board' && (
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3.5">
            {STAGES.map((stage) => {
              const colRows = rows.filter((r) => r.stage === stage);
              return (
                <div
                  key={stage}
                  className="rounded-lg border border-border bg-muted/35 p-3 flex flex-col gap-2.5"
                >
                  <div className="flex items-center justify-between px-1">
                    <span className="text-sm font-semibold text-foreground">{stage}</span>
                    <span className="rounded-md border border-border bg-card px-2 py-0.5 text-xs font-mono text-muted-foreground tabular-nums">
                      {colRows.length}
                    </span>
                  </div>
                  {colRows.map((rec) => {
                    const owner = getUserById(rec.ownerId);
                    const nextStage = STAGES[(STAGES.indexOf(stage) + 1) % STAGES.length];
                    return (
                      <div
                        key={rec.id}
                        onClick={() => setSelectedRecord(rec)}
                        className="group rounded-lg border border-border bg-card p-3.5 hover:border-primary/45 transition-colors cursor-pointer space-y-2.5"
                      >
                        <div className="flex items-center justify-between">
                          <span className="rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-mono font-semibold text-muted-foreground tabular-nums">
                            {rec.priority}
                          </span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              updateBaseRecordStage(rec.id, nextStage);
                            }}
                            className="text-xs font-medium text-primary opacity-0 group-hover:opacity-100 focus-within:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 hover:underline transition-opacity cursor-pointer"
                          >
                            Move → {nextStage}
                          </button>
                        </div>
                        <p className="text-sm font-semibold text-foreground leading-snug">
                          {rec.title}
                        </p>
                        <div className="flex items-center justify-between pt-1">
                          <UserAvatar user={owner} size="xs" />
                          <span className="text-xs text-muted-foreground tabular-nums">
                            {rec.targetDate}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}

        {view === 'dashboard' && (
          <div className="max-w-5xl mx-auto space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="rounded-lg border border-border bg-card p-4">
                <p className="text-xs text-muted-foreground">Total Rows</p>
                <p className="text-2xl font-bold font-mono text-foreground mt-1 tabular-nums">
                  <NumberFlow value={rows.length} />
                </p>
              </div>
              <div className="rounded-lg border border-border bg-card p-4">
                <p className="text-xs text-muted-foreground">Done</p>
                <p className="text-2xl font-bold font-mono text-foreground mt-1 tabular-nums">
                  <NumberFlow value={doneCount} />
                </p>
              </div>
              <div className="rounded-lg border border-border bg-card p-4">
                <p className="text-xs text-muted-foreground">P0 Priority</p>
                <p className="text-2xl font-bold font-mono text-foreground mt-1 tabular-nums">
                  <NumberFlow value={p0Count} />
                </p>
              </div>
              <div className="rounded-lg border border-border bg-card p-4">
                <p className="text-xs text-muted-foreground">Summarized</p>
                <p className="text-2xl font-bold font-mono text-foreground mt-1 tabular-nums">
                  <NumberFlow value={enrichedCount} />
                  <span className="text-sm font-normal text-muted-foreground">/{rows.length}</span>
                </p>
              </div>
            </div>

            <div className="rounded-lg border border-border bg-card p-5 space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Rows by Stage
              </h3>
              {STAGES.map((st) => {
                const count = rows.filter((r) => r.stage === st).length;
                return (
                  <div key={st} className="space-y-1">
                    <div className="flex justify-between text-sm">
                      <span className="font-medium text-foreground">{st}</span>
                      <span className="font-mono text-muted-foreground tabular-nums">
                        <NumberFlow value={count} />
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-muted overflow-hidden">
                      <div
                        className="h-full rounded-full bg-primary transition-[width] duration-300 ease-[cubic-bezier(0.23,1,0.32,1)]"
                        style={{ width: `${Math.max(8, (count / Math.max(rows.length, 1)) * 100)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Vaul Slide-Over Record Details Drawer */}
      <Drawer.Root
        direction="right"
        open={Boolean(selectedRecord)}
        onOpenChange={(open) => {
          if (!open) setSelectedRecord(null);
        }}
      >
        <Drawer.Portal>
          <Drawer.Overlay className="fixed inset-0 z-40 bg-black/40 backdrop-blur-[1.5px]" />
          <Drawer.Content className="fixed inset-y-0 right-0 z-50 w-full max-w-md border-l border-border bg-card text-foreground shadow-xl flex flex-col outline-none">
            {selectedRecord && (
              <>
                <div className="px-5 py-3.5 border-b border-border flex items-center justify-between gap-2">
                  <div>
                    <span className="text-xs font-mono font-semibold text-primary tabular-nums">
                      ROW · {selectedRecord.id.toUpperCase()}
                    </span>
                    <Drawer.Title className="text-base font-semibold text-foreground mt-0.5">
                      {selectedRecord.title}
                    </Drawer.Title>
                    <Drawer.Description className="sr-only">
                      Record details for {selectedRecord.title}
                    </Drawer.Description>
                  </div>
                  <Drawer.Close asChild>
                    <Button variant="ghost" size="icon" aria-label="Close record details">
                      <X className="h-4 w-4" />
                    </Button>
                  </Drawer.Close>
                </div>

                <div className="flex-1 p-5 pb-24 space-y-4 overflow-y-auto text-sm">
                  <div className="grid grid-cols-2 gap-3">
                    <div className="rounded-md border border-border bg-muted/35 p-3">
                      <p className="text-xs text-muted-foreground font-medium">Department</p>
                      <p className="font-semibold text-foreground mt-0.5">{selectedRecord.department}</p>
                    </div>
                    <div className="rounded-md border border-border bg-muted/35 p-3">
                      <p className="text-xs text-muted-foreground font-medium">Target Date</p>
                      <p className="font-mono font-semibold text-foreground mt-0.5 tabular-nums">
                        {selectedRecord.targetDate}
                      </p>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="rounded-md border border-border bg-muted/35 p-3">
                      <p className="text-xs text-muted-foreground font-medium">Stage</p>
                      <p className="font-semibold text-foreground mt-0.5">{selectedRecord.stage}</p>
                    </div>
                    <div className="rounded-md border border-border bg-muted/35 p-3">
                      <p className="text-xs text-muted-foreground font-medium">Priority</p>
                      <p className="font-mono font-semibold text-foreground mt-0.5 tabular-nums">
                        {selectedRecord.priority}
                      </p>
                    </div>
                  </div>

                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5">
                      Notes
                    </p>
                    <p className="text-foreground/85 leading-relaxed">{selectedRecord.notes}</p>
                  </div>

                  <div className="rounded-lg border border-primary/25 bg-primary/[0.05] p-3.5">
                    <p className="text-xs font-semibold uppercase tracking-wider text-primary mb-1.5">
                      AI Summary
                    </p>
                    <p className="text-foreground/90 leading-relaxed">
                      {selectedRecord.aiFilled
                        ? selectedRecord.aiFieldSummary
                        : 'Not summarized yet. Click "AI Summarize" in the toolbar.'}
                    </p>
                  </div>
                </div>
              </>
            )}
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
    </div>
  );
};
