import React from 'react';
import { Button } from '../../../../components/ui/button';
import { Checkbox } from '../../../../components/ui/checkbox';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { inputClass, labelClass } from '../../registryWork/formStyles';
import type { ColumnPrefs, WorkGroup, WorkSort } from './types';

const GROUPS: { value: WorkGroup; label: string }[] = [
  { value: '', label: 'None' },
  { value: 'Project', label: 'Project' },
  { value: 'Team', label: 'Team' },
  { value: 'Assignee', label: 'Assignee' },
  { value: 'Type', label: 'Type' },
  { value: 'Status', label: 'Status' },
];

const SORTS: WorkSort[] = ['Due date', 'Priority', 'Title', 'Key', 'Recently updated'];

const COLUMNS: { key: keyof ColumnPrefs; label: string }[] = [
  { key: 'start', label: 'Start date' },
  { key: 'priority', label: 'Priority' },
  { key: 'labels', label: 'Labels' },
];

export interface DisplayOptionsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  group: WorkGroup;
  sort: WorkSort;
  columns: ColumnPrefs;
  onGroupChange: (group: WorkGroup) => void;
  onSortChange: (sort: WorkSort) => void;
  onColumnsChange: (columns: ColumnPrefs) => void;
}

export const DisplayOptionsDialog: React.FC<DisplayOptionsDialogProps> = ({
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
    <DialogContent
      title="Display options"
      description="Group, sort and choose optional list columns."
      className="max-w-lg p-0 overflow-hidden"
    >
      <div className="max-h-[72vh] space-y-4 overflow-y-auto p-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className={labelClass}>
            <span>Group by</span>
            <select
              value={group}
              onChange={(event) => onGroupChange(event.target.value as WorkGroup)}
              className={inputClass}
            >
              {GROUPS.map((option) => (
                <option key={option.value || 'none'} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className={labelClass}>
            <span>Sort by</span>
            <select
              value={sort}
              onChange={(event) => onSortChange(event.target.value as WorkSort)}
              className={inputClass}
            >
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
          <p className="text-xs text-fg-3">
            Key, title, type, parent, project, team, status, readiness, assignee and due always show.
          </p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {COLUMNS.map((column) => (
              <label
                key={column.key}
                className="flex min-h-9 items-center gap-2 rounded-md px-1.5 text-sm text-foreground max-md:min-h-11"
              >
                <Checkbox
                  checked={columns[column.key]}
                  onCheckedChange={(checked) =>
                    onColumnsChange({ ...columns, [column.key]: checked })
                  }
                  aria-label={column.label}
                />
                <span>{column.label}</span>
              </label>
            ))}
          </div>
        </fieldset>
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
        <Button type="button" onClick={() => onOpenChange(false)} className="max-md:h-11">
          Apply display
        </Button>
      </div>
    </DialogContent>
  </Dialog>
);
