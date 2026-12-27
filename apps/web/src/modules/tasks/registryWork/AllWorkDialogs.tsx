import React from 'react';
import type { TaskItem, TaskProject, Team } from '../../../types/achilles';
import type { FilterDialogProps } from './FilterDialog';
import type { WorkSurface } from '../workSurface';
import { BulkDialog } from './BulkDialog';
import { CreateWorkDialog, type CreateWorkDefaults } from './CreateWorkDialog';
import { CustomTypeDialog } from './CustomTypeDialog';
import { DisplayDialog } from './DisplayDialog';
import { FilterDialog } from './FilterDialog';
import { SaveViewDialog } from './SaveViewDialog';
import type { ColumnPrefs, CustomWorkType, GroupKey, SortKey, WorkFilters } from './types';
import type { BulkPatch } from './workRules';

export type AllWorkDialogName = 'filter' | 'display' | 'bulk' | 'save' | 'create' | 'type' | null;

export interface AllWorkDialogsProps {
  dialog: AllWorkDialogName;
  setDialog: (next: AllWorkDialogName) => void;
  surface: WorkSurface;
  baseItems: TaskItem[];
  bulkCandidates: TaskItem[];
  projects: TaskProject[];
  teams: Team[];
  customTypes: CustomWorkType[];
  filters: WorkFilters;
  onFiltersChange: (next: WorkFilters) => void;
  productChoices: FilterDialogProps['productChoices'];
  featureChoices: FilterDialogProps['featureChoices'];
  onResetLocal: () => void;
  group: GroupKey;
  sort: SortKey;
  columns: ColumnPrefs;
  onGroupChange: (next: GroupKey) => void;
  onSortChange: (next: SortKey) => void;
  onColumnsChange: (next: ColumnPrefs) => void;
  visibleSelected: Set<string>;
  onToggleSelect: (id: string, checked: boolean) => void;
  onApplyBulk: (patch: BulkPatch) => string | null;
  onSaveView: (name: string) => string | null;
  savedName: string;
  createDefaults: CreateWorkDefaults;
  onCreated: (id: string) => void;
}

export const AllWorkDialogs: React.FC<AllWorkDialogsProps> = ({
  dialog,
  setDialog,
  surface,
  baseItems,
  bulkCandidates,
  projects,
  teams,
  customTypes,
  filters,
  onFiltersChange,
  productChoices,
  featureChoices,
  onResetLocal,
  group,
  sort,
  columns,
  onGroupChange,
  onSortChange,
  onColumnsChange,
  visibleSelected,
  onToggleSelect,
  onApplyBulk,
  onSaveView,
  savedName,
  createDefaults,
  onCreated,
}) => (
  <>
    <FilterDialog
      open={dialog === 'filter'}
      onOpenChange={(open) => setDialog(open ? 'filter' : null)}
      surface={surface}
      items={baseItems}
      projects={projects}
      customTypes={customTypes}
      filters={filters}
      onChange={onFiltersChange}
      productChoices={productChoices}
      featureChoices={featureChoices}
      onReset={onResetLocal}
    />
    <DisplayDialog
      open={dialog === 'display'}
      onOpenChange={(open) => setDialog(open ? 'display' : null)}
      group={group}
      sort={sort}
      columns={columns}
      onGroupChange={onGroupChange}
      onSortChange={onSortChange}
      onColumnsChange={onColumnsChange}
    />
    <BulkDialog
      open={dialog === 'bulk'}
      onOpenChange={(open) => setDialog(open ? 'bulk' : null)}
      candidates={bulkCandidates}
      projects={projects}
      teams={teams}
      selectedIds={visibleSelected}
      onToggle={onToggleSelect}
      onApply={onApplyBulk}
    />
    <SaveViewDialog
      open={dialog === 'save'}
      onOpenChange={(open) => setDialog(open ? 'save' : null)}
      onSave={onSaveView}
      initialName={savedName}
    />
    <CreateWorkDialog
      open={dialog === 'create'}
      onOpenChange={(open) => setDialog(open ? 'create' : null)}
      surface={surface}
      defaults={createDefaults}
      onCreated={onCreated}
    />
    <CustomTypeDialog open={dialog === 'type'} onOpenChange={(open) => setDialog(open ? 'type' : null)} />
  </>
);
