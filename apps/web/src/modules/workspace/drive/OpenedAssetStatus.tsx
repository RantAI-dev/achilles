import React from 'react';
import { formatUserFacingError, isRefused } from '../../../api/errors';
import { AchillesLoader } from '../../../components/ui/AchillesLoader';
import { Button } from '../../../components/ui/button';

interface OpenedAssetStatusProps {
  loading: boolean;
  /** Why a share link shows this file no longer, or null. */
  linkEnd: string | null;
  /** The file query's error, or null. A refused file is not an error here: see `isRefused`. */
  error: unknown;
  /** The viewer may see the file, but no editor here opens its kind. */
  unsupported: boolean;
  onBack: () => void;
}

/** What the open view shows instead of a file: the loader while it loads, or why it cannot open. */
export const OpenedAssetStatus: React.FC<OpenedAssetStatusProps> = ({
  loading,
  linkEnd,
  error,
  unsupported,
  onBack,
}) => {
  if (loading) {
    return <AchillesLoader label="Opening file" className="h-full w-full bg-background" />;
  }
  return (
    <div className="h-full flex flex-col items-center justify-center gap-4 bg-background px-6 text-center">
      {linkEnd ? (
        <p role="alert" className="max-w-md text-sm font-medium text-foreground">
          {linkEnd}
        </p>
      ) : error && !isRefused(error) ? (
        <p role="alert" className="max-w-md text-sm font-medium text-destructive">
          {formatUserFacingError(error, 'This file could not be loaded. Try again.')}
        </p>
      ) : (
        <p className="max-w-md text-sm font-medium text-foreground">
          {unsupported && (!error || isRefused(error))
            ? 'This type of file cannot be opened here yet.'
            : 'This file is not available. It may have been moved, or your access changed.'}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button variant="outline" size="md" onClick={onBack} autoFocus>
          Back to Drive
        </Button>
      </div>
    </div>
  );
};
