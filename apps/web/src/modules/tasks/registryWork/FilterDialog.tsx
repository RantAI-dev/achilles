import React from 'react';
import { RotateCcw } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem, TaskProject } from '../../../types/achilles';
import type { WorkSurface } from '../workSurface';
import type { Choice } from '../workQuery/contract';
import { inputClass, labelClass } from './formStyles';
import type { CustomWorkType, WorkFilters } from './types';
import { DEFAULT_FILTERS } from './types';
import { featureOptions, labelOptions, sourceOptions, teamNameOf } from './workRules';

export interface FilterDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  surface: WorkSurface;
  items: TaskItem[];
  projects: TaskProject[];
  customTypes: CustomWorkType[];
  filters: WorkFilters;
  onChange: (filters: WorkFilters) => void;
  productChoices?: Choice[];
  featureChoices?: Choice[];
  onReset?: () => void;
}

export const FilterDialog: React.FC<FilterDialogProps> = ({
  open,
  onOpenChange,
  surface,
  items,
  projects,
  customTypes,
  filters,
  onChange,
  productChoices,
  featureChoices,
  onReset,
}) => {
  const { users, teams, sprints } = useAchilles();
  const set = <K extends keyof WorkFilters>(key: K, value: WorkFilters[K]) => onChange({ ...filters, [key]: value });
  const products = productChoices ?? surface.teams.contexts
    .filter((context) => context.key.startsWith('product:'))
    .map((context) => ({ value: context.key, label: context.name }));
  const features = featureChoices ?? featureOptions(items);
  const labels = labelOptions(items);
  const sprintNames = new Map(sprints.map((sprint) => [sprint.id, sprint.name]));
  for (const item of items) if (item.sprintId && !sprintNames.has(item.sprintId)) sprintNames.set(item.sprintId, item.sprintId);
  const types = new Set(items.map((item) => item.workType?.trim() || ({ epic: 'Epic', story: 'Story', task: 'Task', bug: 'Bug' }[item.issueType ?? 'task'] ?? 'Task')));
  const allTypes = new Set([...types, 'Task', 'Story', 'Bug', 'Epic', 'Content', 'Proposal', 'Approval', 'Request', ...customTypes.map((type) => type.name)]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Filter work" description="Filters combine with AND; reset restores every permitted item." className="max-w-2xl p-0 overflow-hidden">
        <div className="max-h-[72vh] overflow-y-auto p-5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className={labelClass}>
              <span>Product</span>
              <select value={filters.product} onChange={(event) => set('product', event.target.value)} className={inputClass}>
                <option value="">Any product</option>
                <option value="__none__">No product</option>
                {products.map((product) => (
                  <option key={product.value} value={product.value}>
                    {product.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              <span>Feature</span>
              <select value={filters.feature} onChange={(event) => set('feature', event.target.value)} className={inputClass}>
                <option value="">Any feature</option>
                {features.map((feature) => (
                  <option key={feature.value} value={feature.value}>
                    {feature.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              <span>Project</span>
              <select value={filters.project} onChange={(event) => set('project', event.target.value)} className={inputClass}>
                <option value="">Any project</option>
                <option value="__none__">No project</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                    {project.status === 'archived' ? ' (archived)' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              <span>Team</span>
              <select value={filters.team} onChange={(event) => set('team', event.target.value)} className={inputClass}>
                <option value="">Any team</option>
                <option value="__none__">No team</option>
                {teams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {teamNameOf(team.id, [team])}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              <span>Assignee</span>
              <select value={filters.assignee} onChange={(event) => set('assignee', event.target.value)} className={inputClass}>
                <option value="">Anyone</option>
                <option value="__none__">Unassigned</option>
                {users.map((user) => (
                  <option key={user.id} value={user.id}>
                    {user.name}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              <span>Type</span>
              <select value={filters.type} onChange={(event) => set('type', event.target.value)} className={inputClass}>
                <option value="">Any type</option>
                {[...allTypes].map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              <span>Status</span>
              <select value={filters.status} onChange={(event) => set('status', event.target.value)} className={inputClass}>
                <option value="">Any status</option>
                <option value="open">Open</option>
                <option value="blocked">Blocked</option>
                <option value="triage">Triage</option>
                <option value="backlog">Backlog</option>
                <option value="todo">To do</option>
                <option value="in_progress">In progress</option>
                <option value="in_review">In review</option>
                <option value="done">Done</option>
                <option value="declined">Declined</option>
              </select>
            </label>
            <label className={labelClass}>
              <span>Priority</span>
              <select value={filters.priority} onChange={(event) => set('priority', event.target.value)} className={inputClass}>
                <option value="">Any priority</option>
                <option value="urgent">Urgent</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
            </label>
            <label className={labelClass}>
              <span>Sprint</span>
              <select value={filters.sprint} onChange={(event) => set('sprint', event.target.value)} className={inputClass}>
                <option value="">Any sprint</option>
                <option value="__none__">Backlog</option>
                {[...sprintNames.entries()].map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              <span>Archived projects</span>
              <select value={filters.archive} onChange={(event) => set('archive', event.target.value as WorkFilters['archive'])} className={inputClass}>
                <option value="hide">Hide archived</option>
                <option value="include">Include archived</option>
                <option value="only">Only archived</option>
              </select>
            </label>
            <label className={labelClass}>
              <span>Source</span>
              <select value={filters.source} onChange={(event) => set('source', event.target.value)} className={inputClass}>
                <option value="">Any source</option>
                {sourceOptions().map((source) => (
                  <option key={source.value} value={source.value}>
                    {source.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              <span>Label</span>
              <select value={filters.label} onChange={(event) => set('label', event.target.value)} className={inputClass}>
                <option value="">Any label</option>
                {labels.map((label) => (
                  <option key={label.value} value={label.value}>
                    {label.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              <span>Due from</span>
              <input type="date" value={filters.dueFrom} onChange={(event) => set('dueFrom', event.target.value)} className={inputClass} />
            </label>
            <label className={labelClass}>
              <span>Due to</span>
              <input type="date" value={filters.dueTo} onChange={(event) => set('dueTo', event.target.value)} className={inputClass} />
            </label>
            <label className={labelClass}>
              <span>Blocker</span>
              <select value={filters.blocker} onChange={(event) => set('blocker', event.target.value)} className={inputClass}>
                <option value="">Any blocker state</option>
                <option value="blocked">Blocked</option>
                <option value="ready">Ready</option>
              </select>
            </label>
          </div>
        </div>
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-5 py-3">
          <Button type="button" variant="ghost" onClick={() => (onReset ? onReset() : onChange({ ...DEFAULT_FILTERS }))}>
            <RotateCcw className="h-3.5 w-3.5" />
            Reset
          </Button>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="button" onClick={() => onOpenChange(false)}>
              Apply filters
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
