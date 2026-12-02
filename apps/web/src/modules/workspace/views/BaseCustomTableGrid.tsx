import React, { useMemo, useRef, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import {
  AlignJustify,
  Calendar,
  Hash,
  ListFilter,
  Plus,
  Search,
  Trash2,
  Type,
  X,
} from 'lucide-react';
import { useAchilles } from '../../../store/AchillesContext';
import type { BaseCustomTable, BaseCustomTableColumn } from '../../../types/achilles';
import { Button } from '../../../components/ui/button';
import { Select, type SelectOption } from '../../../components/ui/select';
import { Tooltip } from '../../../components/ui/tooltip';

type RowHeight = 'short' | 'medium' | 'tall';

const ROW_HEIGHT_CLASS: Record<RowHeight, string> = {
  short: 'h-9',
  medium: 'h-11',
  tall: 'h-14',
};

const ROW_HEIGHT_LABEL: Record<RowHeight, string> = {
  short: 'Short',
  medium: 'Medium',
  tall: 'Tall',
};

const COL_TYPE_OPTIONS: SelectOption<BaseCustomTableColumn['type']>[] = [
  { value: 'text', label: 'Text' },
  { value: 'select', label: 'Select' },
  { value: 'number', label: 'Number' },
  { value: 'date', label: 'Date' },
];

const InlineCellInput: React.FC<{
  value: string;
  onCommit: (next: string) => void;
  type?: 'text' | 'number' | 'date';
  placeholder?: string;
  className?: string;
  readOnly?: boolean;
}> = ({ value, onCommit, type = 'text', placeholder, className, readOnly = false }) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const cancelRef = useRef(false);

  const displayVal = editing ? draft : value;

  if (readOnly) {
    return (
      <div
        className={`w-full h-full flex items-center px-3 text-sm text-foreground truncate ${className ?? ''}`}
      >
        {value || <span className="text-muted-foreground/60">{placeholder ?? '—'}</span>}
      </div>
    );
  }

  return (
    <input
      type={type}
      value={displayVal}
      placeholder={placeholder}
      onFocus={() => {
        cancelRef.current = false;
        setDraft(value);
        setEditing(true);
      }}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          (e.currentTarget as HTMLInputElement).blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          cancelRef.current = true;
          setDraft(value);
          setEditing(false);
          (e.currentTarget as HTMLInputElement).blur();
        }
      }}
      onBlur={() => {
        if (cancelRef.current) {
          cancelRef.current = false;
          setEditing(false);
          return;
        }
        setEditing(false);
        if (draft !== value) {
          onCommit(draft);
        }
      }}
      className={`w-full h-full bg-transparent px-3 text-sm text-foreground placeholder:text-muted-foreground/60 focus:outline-none ${className ?? ''}`}
    />
  );
};

function colTypeIcon(type: BaseCustomTableColumn['type']) {
  if (type === 'select') return ListFilter;
  if (type === 'number') return Hash;
  if (type === 'date') return Calendar;
  return Type;
}

export const BaseCustomTableGrid: React.FC<{ table: BaseCustomTable; canEdit?: boolean }> = ({
  table,
  canEdit = false,
}) => {
  const {
    addBaseCustomTableRow,
    updateBaseCustomTableCell,
    deleteBaseCustomTableRows,
    addBaseCustomTableColumn,
  } = useAchilles();

  const [searchQuery, setSearchQuery] = useState('');
  const [searchExpanded, setSearchExpanded] = useState(false);
  const [rowHeight, setRowHeight] = useState<RowHeight>('medium');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [inlineNewTitle, setInlineNewTitle] = useState('');
  const inlineInputRef = useRef<HTMLInputElement | null>(null);

  // Add Column Popover
  const [addColOpen, setAddColOpen] = useState(false);
  const [newColLabel, setNewColLabel] = useState('');
  const [newColType, setNewColType] = useState<BaseCustomTableColumn['type']>('text');
  const [newColOptions, setNewColOptions] = useState('To Do, In Progress, Done');

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return table.rows;
    return table.rows.filter((row) =>
      Object.values(row.values).some((v) => v.toLowerCase().includes(q))
    );
  }, [table.rows, searchQuery]);

  const allSelected =
    filteredRows.length > 0 && filteredRows.every((r) => selectedIds.includes(r.id));

  const toggleSelectAll = () => {
    if (!canEdit) return;
    if (allSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(filteredRows.map((r) => r.id));
    }
  };

  const toggleSelectRow = (rowId: string) => {
    if (!canEdit) return;
    setSelectedIds((prev) =>
      prev.includes(rowId) ? prev.filter((id) => id !== rowId) : [...prev, rowId]
    );
  };

  const cycleRowHeight = () => {
    setRowHeight((prev) => (prev === 'short' ? 'medium' : prev === 'medium' ? 'tall' : 'short'));
  };

  const handleAddInlineRow = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit || !inlineNewTitle.trim()) return;
    addBaseCustomTableRow(table.id, inlineNewTitle.trim());
    setInlineNewTitle('');
  };

  const handleAddColumn = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit || !newColLabel.trim()) return;
    const opts =
      newColType === 'select'
        ? newColOptions
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
    addBaseCustomTableColumn(table.id, newColLabel.trim(), newColType, opts);
    setNewColLabel('');
    setNewColType('text');
    setAddColOpen(false);
  };

  const rowH = ROW_HEIGHT_CLASS[rowHeight];

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-background">
      {/* Bar 2 (h-10 / 40px): Unified Slim View & Action Toolbar */}
      <div className="h-10 px-4 border-b border-border bg-card flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 min-w-0">
          {canEdit && (
            <>
              <Tooltip content="Add new record">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => inlineInputRef.current?.focus()}
                  className="h-7 px-2 text-xs font-medium text-primary hover:bg-primary/10 hover:text-primary shrink-0"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add</span>
                </Button>
              </Tooltip>

              <div className="h-3.5 w-px bg-border mx-1 shrink-0" />
            </>
          )}

          <Tooltip content={`Row height: ${ROW_HEIGHT_LABEL[rowHeight]}`}>
            <button
              type="button"
              onClick={cycleRowHeight}
              aria-label={`Row height: ${ROW_HEIGHT_LABEL[rowHeight]}`}
              className="inline-flex items-center justify-center h-7 w-7 rounded-md border border-transparent bg-transparent text-muted-foreground hover:bg-muted/70 hover:text-foreground select-none cursor-pointer transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] shrink-0"
            >
              <AlignJustify className="h-3.5 w-3.5" />
            </button>
          </Tooltip>

          {canEdit && selectedIds.length > 0 && (
            <Button
              variant="destructive"
              size="sm"
              className="h-7 px-2 text-xs tabular-nums ml-1"
              onClick={() => {
                deleteBaseCustomTableRows(table.id, selectedIds);
                setSelectedIds([]);
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete ({selectedIds.length})
            </Button>
          )}
        </div>

        <div className="flex items-center shrink-0">
          {searchExpanded || searchQuery ? (
            <div className="relative flex items-center">
              <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 pointer-events-none" />
              <input
                type="text"
                autoFocus
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onBlur={() => {
                  if (!searchQuery) setSearchExpanded(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setSearchQuery('');
                    setSearchExpanded(false);
                  }
                }}
                placeholder={`Search ${table.name}...`}
                aria-label={`Search ${table.name}`}
                className="h-7 w-44 sm:w-52 rounded-md border border-input bg-background pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary transition-[width,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]"
              />
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setSearchExpanded(false);
                }}
                aria-label="Close search"
                className="absolute right-2 text-muted-foreground hover:text-foreground cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <Tooltip content={`Search ${table.name}`}>
              <button
                type="button"
                onClick={() => setSearchExpanded(true)}
                aria-label={`Search ${table.name}`}
                className="inline-flex items-center justify-center h-7 w-7 rounded-md text-muted-foreground hover:bg-muted/70 hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
              >
                <Search className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Spreadsheet Grid */}
      <div className="overflow-auto flex-1 pb-20">
        <table className="w-full border-separate border-spacing-0 text-left text-sm min-w-max">
          <thead className="sticky top-0 z-20 bg-muted/95 backdrop-blur-xs">
            <tr className="h-9 text-xs font-medium text-muted-foreground">
              <th className="sticky left-0 z-30 w-12 bg-muted border-r border-b border-border/80 p-0 text-center align-middle">
                <div className="w-12 flex items-center justify-center">
                  {canEdit ? (
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={toggleSelectAll}
                      aria-label="Select all records"
                      className="h-3.5 w-3.5 rounded border-border accent-primary cursor-pointer"
                    />
                  ) : (
                    <span className="text-[11px] font-mono text-muted-foreground">#</span>
                  )}
                </div>
              </th>
              {table.columns.map((col, colIdx) => {
                const Icon = colTypeIcon(col.type);
                const isPrimary = colIdx === 0;
                return (
                  <th
                    key={col.key}
                    className={`${
                      isPrimary
                        ? 'sticky left-12 z-30 w-[260px] min-w-[260px] bg-muted border-r-2 border-r-border border-b border-b-border/80'
                        : 'w-[180px] min-w-[180px] bg-muted border-r border-b border-border/80'
                    } px-3 font-medium`}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Icon className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{col.label}</span>
                    </span>
                  </th>
                );
              })}

              {/* + Add Field Column */}
              {canEdit && (
                <th className="w-11 min-w-[44px] bg-muted border-b border-border/80 p-0 text-center">
                  <Popover.Root open={addColOpen} onOpenChange={setAddColOpen}>
                    <Tooltip content="Add field">
                      <Popover.Trigger
                        aria-label="Add field"
                        className="w-full h-9 inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer"
                      >
                        <Plus className="h-4 w-4" />
                      </Popover.Trigger>
                    </Tooltip>
                    <Popover.Portal>
                      <Popover.Positioner sideOffset={6} align="end" className="z-50">
                        <Popover.Popup className="w-68 rounded-lg border border-border bg-popover p-3.5 text-popover-foreground shadow-lg outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                          <form onSubmit={handleAddColumn} className="space-y-3">
                            <div className="flex items-center justify-between">
                              <span className="text-xs font-semibold text-foreground">Add Field</span>
                              <button
                                type="button"
                                onClick={() => setAddColOpen(false)}
                                aria-label="Close add field"
                                className="text-muted-foreground hover:text-foreground cursor-pointer"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>
                            <div className="space-y-1">
                              <label className="text-[11px] font-medium text-muted-foreground">
                                Field Name
                              </label>
                              <input
                                type="text"
                                autoFocus
                                value={newColLabel}
                                onChange={(e) => setNewColLabel(e.target.value)}
                                placeholder="e.g. Priority, Effort, Link..."
                                className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                              />
                            </div>
                            <div className="space-y-1">
                              <label className="text-[11px] font-medium text-muted-foreground">
                                Field Type
                              </label>
                              <Select
                                size="sm"
                                value={newColType}
                                onValueChange={setNewColType}
                                options={COL_TYPE_OPTIONS}
                                aria-label="Field type"
                                className="w-full"
                              />
                            </div>
                            {newColType === 'select' && (
                              <div className="space-y-1">
                                <label className="text-[11px] font-medium text-muted-foreground">
                                  Options (comma-separated)
                                </label>
                                <input
                                  type="text"
                                  value={newColOptions}
                                  onChange={(e) => setNewColOptions(e.target.value)}
                                  className="w-full h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground focus:outline-none focus:border-primary"
                                />
                              </div>
                            )}
                            <div className="flex justify-end gap-1.5 pt-1">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => setAddColOpen(false)}
                              >
                                Cancel
                              </Button>
                              <Button type="submit" size="sm" disabled={!newColLabel.trim()}>
                                Add Field
                              </Button>
                            </div>
                          </form>
                        </Popover.Popup>
                      </Popover.Positioner>
                    </Popover.Portal>
                  </Popover.Root>
                </th>
              )}
            </tr>
          </thead>

          <tbody>
            {filteredRows.map((row, idx) => {
              const checked = canEdit && selectedIds.includes(row.id);
              return (
                <tr key={row.id} className={`${rowH} group transition-colors hover:bg-muted/30`}>
                  <td className="sticky left-0 z-20 w-12 bg-card group-hover:bg-muted/35 border-r border-b border-border/80 p-0 text-center align-middle select-none">
                    <div className="w-12 flex items-center justify-center">
                      <span
                        className={`text-xs font-mono tabular-nums text-muted-foreground ${
                          canEdit ? (checked ? 'hidden' : 'group-hover:hidden') : ''
                        }`}
                      >
                        {idx + 1}
                      </span>
                      {canEdit && (
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSelectRow(row.id)}
                          aria-label={`Select row ${idx + 1}`}
                          className={`h-3.5 w-3.5 rounded border-border accent-primary cursor-pointer ${
                            checked ? 'inline-block' : 'hidden group-hover:inline-block'
                          }`}
                        />
                      )}
                    </div>
                  </td>

                  {table.columns.map((col, colIdx) => {
                    const isPrimary = colIdx === 0;
                    const val = row.values[col.key] ?? '';
                    const selectOpts: SelectOption[] = (col.options ?? []).map((opt) => ({
                      value: opt,
                      label: opt,
                    }));

                    return (
                      <td
                        key={col.key}
                        className={`${
                          isPrimary
                            ? 'sticky left-12 z-20 w-[260px] min-w-[260px] bg-card group-hover:bg-muted/35 border-r-2 border-r-border border-b border-b-border/80'
                            : 'w-[180px] min-w-[180px] bg-card group-hover:bg-muted/35 border-r border-b border-border/80'
                        } p-0 align-middle ${
                          canEdit
                            ? 'focus-within:ring-2 focus-within:ring-primary focus-within:ring-inset focus-within:bg-primary/[0.03]'
                            : ''
                        }`}
                      >
                        {col.type === 'select' && selectOpts.length > 0 ? (
                          <div className="px-2">
                            <Select
                              variant="cell"
                              value={val || selectOpts[0].value}
                              disabled={!canEdit}
                              onValueChange={(next) => {
                                if (!canEdit) return;
                                updateBaseCustomTableCell(table.id, row.id, col.key, next);
                              }}
                              options={selectOpts}
                              aria-label={col.label}
                              renderValue={(opt) => (
                                <span className="inline-flex items-center rounded-full border border-primary/25 bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary">
                                  {opt?.label ?? val}
                                </span>
                              )}
                            />
                          </div>
                        ) : (
                          <InlineCellInput
                            type={
                              col.type === 'number'
                                ? 'number'
                                : col.type === 'date'
                                  ? 'date'
                                  : 'text'
                            }
                            value={val}
                            readOnly={!canEdit}
                            placeholder={isPrimary ? 'Untitled...' : '—'}
                            className={isPrimary ? 'font-medium' : ''}
                            onCommit={(next) => {
                              if (!canEdit) return;
                              updateBaseCustomTableCell(table.id, row.id, col.key, next);
                            }}
                          />
                        )}
                      </td>
                    );
                  })}

                  {canEdit && <td className="w-11 bg-card border-b border-border/80" />}
                </tr>
              );
            })}

            {/* Inline + Add Record Ghost Row */}
            {canEdit && (
              <tr className="h-10">
                <td className="sticky left-0 z-20 w-12 bg-card border-r border-b border-border/80 p-0 text-center text-muted-foreground">
                  <div className="w-12 flex items-center justify-center">
                    <Plus className="h-3.5 w-3.5" />
                  </div>
                </td>
                <td
                  colSpan={table.columns.length + 1}
                  className="bg-card border-b border-border/80 p-0"
                >
                  <form onSubmit={handleAddInlineRow} className="w-full h-full">
                    <input
                      ref={inlineInputRef}
                      type="text"
                      value={inlineNewTitle}
                      onChange={(e) => setInlineNewTitle(e.target.value)}
                      placeholder={`+ Add record to ${table.name} — type and press Enter...`}
                      className="w-full h-10 bg-transparent px-3 text-xs text-foreground placeholder:text-muted-foreground/75 focus:outline-none focus:bg-primary/[0.03]"
                    />
                  </form>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Footer */}
      <div className="px-4 py-2 border-t border-border bg-card flex items-center justify-between text-xs text-muted-foreground shrink-0">
        <span className="font-mono tabular-nums">
          <strong className="text-foreground">{filteredRows.length}</strong> records
          {canEdit
            ? ' · Click any cell to edit inline · Enter commits · Esc cancels'
            : ' · Read-only view'}
        </span>
        <span className="font-mono tabular-nums">{table.columns.length} fields</span>
      </div>
    </div>
  );
};
