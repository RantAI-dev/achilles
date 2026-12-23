import React from 'react';
import { LayoutGrid, List } from 'lucide-react';
import { SearchInput } from '../../../components/ui/SearchInput';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { Select, type SelectOption } from '../../../components/ui/select';
import type { WorkspaceAssetType } from '../../../types/achilles';
import { DriveNewMenu } from './DriveNewMenu';
import type { DriveSortKey, DriveTypeFilter } from './driveTypes';

const TYPE_FILTER_OPTIONS: SelectOption<DriveTypeFilter>[] = [
  { value: 'all', label: 'All Types' },
  { value: 'doc', label: 'Docs' },
  { value: 'sheet', label: 'Sheets' },
  { value: 'slide', label: 'Slides' },
  { value: 'form', label: 'Forms' },
  { value: 'base', label: 'Base' },
  { value: 'file', label: 'Files' },
];

const SORT_OPTIONS: SelectOption<DriveSortKey>[] = [
  { value: 'updatedAt', label: 'Last modified' },
  { value: 'title', label: 'Name' },
  { value: 'owner', label: 'Owner' },
  { value: 'kind', label: 'Type' },
  { value: 'space', label: 'Space' },
];

interface DriveToolbarProps {
  searchQuery: string;
  setSearchQuery: (value: string) => void;
  typeFilter: DriveTypeFilter;
  setTypeFilter: (value: DriveTypeFilter) => void;
  layout: 'grid' | 'list';
  setLayout: (value: 'grid' | 'list') => void;
  canEditActiveSpace: boolean;
  onCreateAsset: (type: WorkspaceAssetType) => void;
  onOpenBaseTemplate: () => void;
  /** Whether the New menu offers Upload here (creating allowed, never a guest into My Drive). */
  canUpload: boolean;
  onUploadFiles: (files: FileList) => void;
  /** Where the New menu's imports land, and how their result opens. */
  importPlace: { spaceId: string | null; onOpenAsset: (assetId: string) => void };
  /** Whether the Sort by select shows. Recent is always newest first, so it never does. */
  showSort: boolean;
  /** In Trash neither the layout toggle nor the New menu (nor its read-only stand-in) shows. */
  inTrash?: boolean;
  /** Inside a Space every row shares it, so sorting by Space is left out. */
  inSpace: boolean;
  sortKey: DriveSortKey;
  onSortKeyChange: (key: DriveSortKey) => void;
}

/** Right half of the Drive header: search, the type filter, the sort, the layout toggle, and New. */
export const DriveToolbar: React.FC<DriveToolbarProps> = ({
  searchQuery,
  setSearchQuery,
  typeFilter,
  setTypeFilter,
  layout,
  setLayout,
  canEditActiveSpace,
  onCreateAsset,
  onOpenBaseTemplate,
  canUpload,
  onUploadFiles,
  importPlace,
  showSort,
  inTrash = false,
  inSpace,
  sortKey,
  onSortKeyChange,
}) => (
  <div className="flex flex-wrap items-center gap-2.5">
    <SearchInput
      value={searchQuery}
      onChange={setSearchQuery}
      placeholder="Search files..."
      className="w-44 sm:w-56"
    />

    <Select
      value={typeFilter}
      onValueChange={setTypeFilter}
      options={TYPE_FILTER_OPTIONS}
      aria-label="Filter by file type"
      className="w-32 sm:w-36"
    />

    {showSort && (
      <Select
        value={sortKey}
        onValueChange={onSortKeyChange}
        options={SORT_OPTIONS.filter((option) => option.value !== 'space' || !inSpace)}
        aria-label="Sort by"
        className="w-36 sm:w-40"
      />
    )}

    {!inTrash && (
      <SegmentedControl<'list' | 'grid'>
        size="md"
        value={layout}
        onValueChange={setLayout}
        ariaLabel="Layout view"
        options={[
          { value: 'list', label: 'List', icon: <List className="h-4 w-4" /> },
          { value: 'grid', label: 'Grid', icon: <LayoutGrid className="h-4 w-4" /> },
        ]}
      />
    )}

    {!inTrash && (
      <DriveNewMenu
        canEdit={canEditActiveSpace}
        onCreateAsset={onCreateAsset}
        onOpenBaseTemplate={onOpenBaseTemplate}
        canUpload={canUpload}
        onUploadFiles={onUploadFiles}
        importPlace={importPlace}
      />
    )}
  </div>
);
