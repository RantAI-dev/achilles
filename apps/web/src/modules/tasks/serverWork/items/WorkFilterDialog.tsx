import React, { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { inputClass, labelClass } from '../../registryWork/formStyles';
import type { TeamResponse } from '../../../../api/clients/teams';
import type { WorkProduct, WorkProject } from '../../../../api/clients/work/contexts';
import type { PersonOption } from './people';
import { BUILTIN_TYPE_KEYS, STAGE_CATEGORIES, statusLabel, typeLabel } from './labels';
import { DEFAULT_FILTERS, type WorkFilterState, type WorkListContext } from './types';
import { MissingTeamOption } from './MissingTeamOption';

export interface WorkFilterDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  filters: WorkFilterState;
  context: WorkListContext;
  onApply: (filters: WorkFilterState) => void;
  projects: readonly WorkProject[];
  products: readonly WorkProduct[];
  teams: readonly TeamResponse[];
  people: readonly PersonOption[];
  observedTypeKeys: readonly string[];
}

export const WorkFilterDialog: React.FC<WorkFilterDialogProps> = ({
  open,
  onOpenChange,
  filters,
  context,
  onApply,
  projects,
  products,
  teams,
  people,
  observedTypeKeys,
}) => {
  const [draft, setDraft] = useState<WorkFilterState>(() => ({ ...filters }));

  useEffect(() => {
    if (open) setDraft({ ...filters });
  }, [open, filters]);

  const set = <K extends keyof WorkFilterState>(key: K, value: WorkFilterState[K]) => {
    setDraft((previous) => ({ ...previous, [key]: value }));
  };

  const typeKeys = [...new Set([...BUILTIN_TYPE_KEYS, ...observedTypeKeys])].sort();
  const activeProducts = products;
  const activeProjects = projects;
  const projectInList = activeProjects.some((project) => project.id === draft.projectId);
  const teamInList = teams.some((team) => team.id === draft.teamId);
  const productInList = activeProducts.some((product) => product.id === draft.productId);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Filter work"
        description="Only work that matches every filter is shown."
        className="max-w-2xl p-0 overflow-hidden"
      >
        <div className="max-h-[72vh] space-y-3 overflow-y-auto p-5">
          {context.mine || context.productId || context.projectId || context.teamId ? (
            <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
              {context.mine
                ? 'This page only shows work assigned to you.'
                : `This page only shows work in this ${context.projectId ? 'project' : context.teamId ? 'team' : 'product'}.`}
            </p>
          ) : null}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {!context.productId && (
              <label className={labelClass}>
                <span>Product</span>
                <select
                  value={draft.productId}
                  onChange={(event) => set('productId', event.target.value)}
                  className={inputClass}
                >
                  <option value="">Any product</option>
                  {draft.productId && !productInList && <option value={draft.productId}>Current product</option>}
                  {activeProducts.map((product) => (
                    <option key={product.id} value={product.id}>
                      {product.name}
                      {product.isArchived ? ' (archived)' : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!context.projectId && (
              <label className={labelClass}>
                <span>Project</span>
                <select
                  value={draft.projectId}
                  onChange={(event) => set('projectId', event.target.value)}
                  className={inputClass}
                >
                  <option value="">Any project</option>
                  <option value="__none__">No project</option>
                  {draft.projectId && draft.projectId !== '__none__' && !projectInList && (
                    <option value={draft.projectId}>Current project</option>
                  )}
                  {activeProjects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                      {project.state === 'archived' ? ' (archived)' : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!context.teamId && (
              <label className={labelClass}>
                <span>Team</span>
                <select
                  value={draft.teamId}
                  onChange={(event) => set('teamId', event.target.value)}
                  className={inputClass}
                >
                  <option value="">Any team</option>
                  <option value="__none__">No team</option>
                  {draft.teamId && draft.teamId !== '__none__' && !teamInList && (
                    <MissingTeamOption teamId={draft.teamId} />
                  )}
                  {teams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!context.mine && (
              <label className={labelClass}>
                <span>Assignee</span>
                <select
                  value={draft.assigneeId}
                  onChange={(event) => set('assigneeId', event.target.value)}
                  className={inputClass}
                >
                  <option value="">Anyone</option>
                  <option value="__none__">Unassigned</option>
                  {people.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className={labelClass}>
              <span>Type</span>
              <select
                value={draft.typeKey}
                onChange={(event) => set('typeKey', event.target.value)}
                className={inputClass}
              >
                <option value="">Any type</option>
                {typeKeys.map((key) => (
                  <option key={key} value={key}>
                    {typeLabel(key)}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              <span>Status</span>
              <select
                value={draft.category}
                onChange={(event) => set('category', event.target.value)}
                className={inputClass}
              >
                <option value="">Any status</option>
                <option value="open">Open work</option>
                {['triage', 'backlog', ...STAGE_CATEGORIES, 'declined'].map((category) => (
                  <option key={category} value={category}>
                    {statusLabel('task', category)}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              <span>Priority</span>
              <select
                value={draft.priority}
                onChange={(event) => set('priority', event.target.value)}
                className={inputClass}
              >
                <option value="">Any priority</option>
                <option value="urgent">Urgent</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
            </label>
            <label className={labelClass}>
              <span>Archived work</span>
              <select
                value={draft.archive}
                onChange={(event) => set('archive', event.target.value as WorkFilterState['archive'])}
                className={inputClass}
              >
                <option value="exclude">Hide archived</option>
                <option value="include">Include archived</option>
                <option value="only">Only archived</option>
              </select>
            </label>
            <label className={labelClass}>
              <span>Label</span>
              <input
                type="text"
                value={draft.label}
                onChange={(event) => set('label', event.target.value)}
                placeholder="Any label"
                className={inputClass}
              />
            </label>
            <label className={labelClass}>
              <span>Due from</span>
              <input
                type="date"
                value={draft.dueFromOn}
                onChange={(event) => set('dueFromOn', event.target.value)}
                className={inputClass}
              />
            </label>
            <label className={labelClass}>
              <span>Due to</span>
              <input
                type="date"
                value={draft.dueToOn}
                onChange={(event) => set('dueToOn', event.target.value)}
                className={inputClass}
              />
            </label>
            <label className={labelClass}>
              <span>Blocker</span>
              <select
                value={draft.blocker}
                onChange={(event) => set('blocker', event.target.value as WorkFilterState['blocker'])}
                className={inputClass}
              >
                <option value="">Any blocker state</option>
                <option value="blocked">Blocked</option>
                <option value="ready">Ready</option>
              </select>
            </label>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3">
          <Button
            type="button"
            variant="ghost"
            onClick={() => setDraft({ ...DEFAULT_FILTERS })}
            className="max-md:h-11"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reset
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              className="max-md:h-11"
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => {
                onApply(draft);
                onOpenChange(false);
              }}
              className="max-md:h-11"
            >
              Apply filters
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
