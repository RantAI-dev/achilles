import React from 'react';
import { cn } from '../../lib/cn';
import { Button } from './button';

export interface LoadMoreFooterProps {
  hasNextPage: boolean;
  loadingMore: boolean;
  disabled?: boolean;
  error?: unknown;
  errorMessage?: string;
  loadMoreLabel?: string;
  loadingLabel?: string;
  onLoadMore: () => void;
  className?: string;
}

/**
 * Shared footer for paginated Work lists: keeps loaded rows visible when "Load more" fails
 * and offers an inline "Try again" action instead of replacing the list.
 */
export const LoadMoreFooter: React.FC<LoadMoreFooterProps> = ({
  hasNextPage,
  loadingMore,
  disabled = false,
  error,
  errorMessage = 'Couldn’t load more items.',
  loadMoreLabel = 'Load more',
  loadingLabel = 'Loading…',
  onLoadMore,
  className,
}) => {
  if (error) {
    return (
      <div
        className={cn(
          'flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2',
          className,
        )}
      >
        <span role="alert" className="min-w-0 flex-1">
          {errorMessage}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={loadingMore || disabled}
          onClick={onLoadMore}
          className="h-8 max-md:h-11"
        >
          {loadingMore ? loadingLabel : 'Try again'}
        </Button>
      </div>
    );
  }

  if (!hasNextPage) return null;

  return (
    <div className={cn('pt-1', className)}>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={loadingMore || disabled}
        onClick={onLoadMore}
        className="h-8 max-md:h-11"
      >
        {loadingMore ? loadingLabel : loadMoreLabel}
      </Button>
    </div>
  );
};
