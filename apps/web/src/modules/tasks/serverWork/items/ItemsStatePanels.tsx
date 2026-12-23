import React from 'react';
import { Button } from '../../../../components/ui/button';
import { formatMutationError } from '../../../../api/errors';
import type { TasksFilter } from '../../../../store/types';

export const WorkUnavailable: React.FC = () => (
  <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-2 bg-background px-6 text-center">
    <h1 className="text-base font-semibold text-foreground">Work is not available</h1>
    <p className="max-w-sm text-sm text-fg-2">
      This editor only runs against the connected Work API.
    </p>
  </div>
);

export const ItemsErrorPanel: React.FC<{
  title: string;
  message: unknown;
  onRetry?: () => void;
  retryLabel?: string;
}> = ({ title, message, onRetry, retryLabel = 'Retry' }) => (
  <div className="mb-6 flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border px-4 py-14 text-center">
    <h2 className="text-base font-semibold text-foreground">{title}</h2>
    <p role="alert" className="max-w-md text-sm text-fg-2">
      {typeof message === 'string' ? message : formatMutationError(message)}
    </p>
    {onRetry ? (
      <Button type="button" variant="outline" size="sm" onClick={onRetry} className="max-md:h-11">
        {retryLabel}
      </Button>
    ) : null}
  </div>
);

/** An empty bucket is usually good news, so it says so and does not ask for more work. */
const BUCKET_EMPTY: Partial<Record<TasksFilter, readonly [string, string]>> = {
  today: ['Nothing due today.', 'Work assigned to you shows up here on its due date.'],
  upcoming: ['Nothing coming up.', 'Work assigned to you with a later due date shows up here.'],
  overdue: ['Nothing overdue.', 'All your open work is on time.'],
  completed: ['Nothing completed yet.', 'Work you finish shows up here.'],
};

export const ItemsEmptyPanel: React.FC<{
  bucket?: TasksFilter;
  filtered: boolean;
  canCreate: boolean;
  onReset: () => void;
  onCreate: () => void;
}> = ({ bucket, filtered, canCreate, onReset, onCreate }) => {
  const bucketText = !filtered && bucket ? BUCKET_EMPTY[bucket] : undefined;
  return (
  <div className="mb-6 flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border px-4 py-14 text-center">
    <p className="text-sm font-medium text-foreground">
      {bucketText ? bucketText[0] : filtered ? 'No work matches this view.' : 'No work here yet.'}
    </p>
    <p className="max-w-sm text-xs text-fg-3">
      {bucketText ? bucketText[1] : filtered
        ? 'Reset the filters to see more work.'
        : canCreate
          ? 'Create a work item to get started.'
          : 'No work is available to you in this view.'}
    </p>
    <div className="flex flex-wrap justify-center gap-2">
      {filtered ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onReset}
          className="max-md:h-11"
        >
          Reset filters
        </Button>
      ) : null}
      {canCreate && !bucketText ? (
        <Button type="button" size="sm" onClick={onCreate} className="max-md:h-11">
          Create work
        </Button>
      ) : null}
    </div>
  </div>
  );
};
