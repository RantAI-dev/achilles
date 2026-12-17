import React from 'react';
import { Button } from '../../../components/ui/button';
import type { TaskProject } from '../../../types/achilles';

interface DriveEmptyStateProps {
  /** The scoped project, when the project filter is what leaves the list empty. */
  scopedProject: TaskProject | null;
  onClearProjectFilter: () => void;
  /** Whether a search text or a type filter is set. */
  hasFilters: boolean;
  onClearFilters: () => void;
}

/** Shown in the browser when the loaded list has no files: by scope, by filter, or not yet. */
export const DriveEmptyState: React.FC<DriveEmptyStateProps> = ({
  scopedProject,
  onClearProjectFilter,
  hasFilters,
  onClearFilters,
}) => {
  if (scopedProject) {
    return (
      <div className="py-16 text-center space-y-3">
        <p className="text-sm text-muted-foreground">
          No files linked to {scopedProject.name} yet.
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
