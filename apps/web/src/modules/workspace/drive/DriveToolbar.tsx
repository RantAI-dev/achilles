import React from 'react';
import { LayoutGrid, List } from 'lucide-react';
import { SearchInput } from '../../../components/ui/SearchInput';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { Select, type SelectOption } from '../../../components/ui/select';
import type { WorkspaceAssetType } from '../../../types/achilles';
import { DriveNewMenu } from './DriveNewMenu';

const TYPE_FILTER_OPTIONS: SelectOption<WorkspaceAssetType | 'all'>[] = [
  { value: 'all', label: 'All Types' },
  { value: 'doc', label: 'Docs' },
  { value: 'sheet', label: 'Sheets' },
  { value: 'slide', label: 'Slides' },
  { value: 'form', label: 'Forms' },
  { value: 'base', label: 'Base' },
];

interface DriveToolbarProps {
  searchQuery: string;
  setSearchQuery: (value: string) => void;
  workspaceTypeFilter: WorkspaceAssetType | 'all';
  setWorkspaceTypeFilter: (value: WorkspaceAssetType | 'all') => void;
  layout: 'grid' | 'list';
  setLayout: (value: 'grid' | 'list') => void;
  canEditActiveSpace: boolean;
  onCreateAsset: (type: WorkspaceAssetType) => void;
  onOpenBaseTemplate: () => void;
}

/** Right half of the Drive header: search, the type filter, the layout toggle, and New. */
export const DriveToolbar: React.FC<DriveToolbarProps> = ({
  searchQuery,
  setSearchQuery,
  workspaceTypeFilter,
  setWorkspaceTypeFilter,
  layout,
  setLayout,
  canEditActiveSpace,
  onCreateAsset,
  onOpenBaseTemplate,
}) => (
  <div className="flex items-center gap-2.5 shrink-0">
    <SearchInput
      value={searchQuery}
      onChange={setSearchQuery}
      placeholder="Search files..."
      className="w-44 sm:w-56"
    />

    <Select
      value={workspaceTypeFilter}
      onValueChange={setWorkspaceTypeFilter}
      options={TYPE_FILTER_OPTIONS}
      aria-label="Filter by file type"
      className="w-32 sm:w-36"
    />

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

    <DriveNewMenu canEdit={canEditActiveSpace} onCreateAsset={onCreateAsset} onOpenBaseTemplate={onOpenBaseTemplate} />
  </div>
);
