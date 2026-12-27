import React from 'react';
import { Button } from '../../../components/ui/button';
import { Checkbox } from '../../../components/ui/checkbox';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { inputClass, labelClass } from './formStyles';
import type { ColumnPrefs, GroupKey, SortKey } from './types';
import { columnsToToggleList } from './workRules';

export interface DisplayDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  group: GroupKey;
  sort: SortKey;
  columns: ColumnPrefs;
  onGroupChange: (group: GroupKey) => void;
  onSortChange: (sort: SortKey) => void;
  onColumnsChange: (columns: ColumnPrefs) => void;
}

const GROUPS: { value: GroupKey; label: string }[] = [
  { value: '', label: 'None' },
  { value: 'Project', label: 'Project' },
  { value: 'Team', label: 'Team' },
  { value: 'Assignee', label: 'Assignee' },
  { value: 'Type', label: 'Type' },
  { value: 'Status', label: 'Status' },
];

const SORTS: SortKey[] = ['Manual order', 'Due date', 'Priority', 'Title', 'Key'];

export const DisplayDialog: React.FC<DisplayDialogProps> = ({
  open,
  onOpenChange,
  group,
  sort,
  columns,
  onGroupChange,
  onSortChange,
  onColumnsChange,
}) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent title="Display options" description="Group, sort and choose optional list columns." className="max-w-lg p-0 overflow-hidden">
      <div className="max-h-[72vh] space-y-4 overflow-y-auto p-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className={labelClass}>
            <span>Group by</span>
            <select value={group} onChange={(event) => onGroupChange(event.target.value as GroupKey)} className={inputClass}>
              {GROUPS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className={labelClass}>
            <span>Sort by</span>
            <select value={sort} onChange={(event) => onSortChange(event.target.value as SortKey)} className={inputClass}>
              {SORTS.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </label>
        </div>
        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-muted-foreground">Columns</legend>
          <p className="text-xs text-fg-3">Key, title, type, parent, project, team, status, readiness, assignee and due always show.</p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {columnsToToggleList().map((column) => {
              const toggle = () => onColumnsChange({ ...columns, [column.key]: !columns[column.key] });
              return (
                <div key={column.key} className="flex min-h-9 items-center gap-1 rounded-md px-1.5 text-sm text-foreground">
                  <Checkbox
                    checked={columns[column.key]}
                    onCheckedChange={toggle}
                    aria-label={column.label}
                  />
                  <button
                    type="button"
                    onClick={toggle}
                    className="min-w-0 flex-1 py-1 text-left text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
                  >
                    {column.label}
                  </button>
                </div>
              );
            })}
          </div>
        </fieldset>
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
        <Button type="button" onClick={() => onOpenChange(false)}>
          Apply display
        </Button>
      </div>
    </DialogContent>
  </Dialog>
);
