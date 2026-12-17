import React from 'react';
import { Button } from '../../../components/ui/button';
import type { TaskProject } from '../../../types/achilles';

interface DriveEmptyStateProps {
  scopedProject: TaskProject | null;
  onClearProjectFilter: () => void;
}

/** Shown in the browser when the current view has no files. */
export const DriveEmptyState: React.FC<DriveEmptyStateProps> = ({ scopedProject, onClearProjectFilter }) => (
  <div className="py-16 text-center space-y-3">
    <p className="text-sm text-muted-foreground">
      {scopedProject
        ? `No files linked to ${scopedProject.name} yet.`
        : 'No files match this view. Try clearing your filter or switching folders.'}
    </p>
    {scopedProject && (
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
    )}
  </div>
);
