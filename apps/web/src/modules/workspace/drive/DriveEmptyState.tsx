import React from 'react';
import { Button } from '../../../components/ui/button';
import type { TaskProject } from '../../../types/achilles';

interface DriveEmptyStateProps {
  /** The scoped project, when the project filter is what leaves the list empty. */
  scopedProject: TaskProject | null;
  onClearProjectFilter: () => void;
  /** Recent holds only the newest files, so an empty scope there says nothing about older ones. */
  recentOnly: boolean;
  /** Whether a search text or a type filter is set. */
  hasFilters: boolean;
  onClearFilters: () => void;
}

/** Rows of skeleton shown while the first page loads. */
export const DriveLoadingRows: React.FC = () => (
  <div className="space-y-2" role="status" aria-label="Loading files">
    {[0, 1, 2, 3, 4].map((row) => (
      <div key={row} className="h-12 rounded-lg bg-muted/40 animate-pulse motion-reduce:animate-none" />
    ))}
  </div>
);

/** Shown in the browser when the loaded list has no files: by scope, by filter, or not yet. */
export const DriveEmptyState: React.FC<DriveEmptyStateProps> = ({
  scopedProject,
  onClearProjectFilter,
  recentOnly,
  hasFilters,
  onClearFilters,
}) => {
  if (scopedProject) {
    return (
      <div className="py-16 text-center space-y-3">
        <p className="text-sm text-muted-foreground">
          {recentOnly
            ? `No recent files linked to ${scopedProject.name}.`
            : `No files linked to ${scopedProject.name} yet.`}
        </p>
        <div className="flex items-center justify-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onClearProjectFilter}
          >
            Clear project filter
          </Button>
        </div>
      </div>
    );
  }
  if (hasFilters) {
    return (
      <div className="py-16 text-center space-y-3">
        <p className="text-sm text-muted-foreground">No files match your filters.</p>
        <div className="flex items-center justify-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onClearFilters}>
            Clear filters
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="py-16 text-center space-y-3">
      <p className="text-sm text-muted-foreground">No files here yet.</p>
    </div>
  );
};
