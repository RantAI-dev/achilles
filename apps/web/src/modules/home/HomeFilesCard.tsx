import React from 'react';
import { Clock3 } from 'lucide-react';
import { HomeFiles } from './HomeFiles';
import { HomeCard, HomeLink } from './homeUi';
import { useHomeRecentFiles } from './useHomeRecentFiles';

interface HomeFilesCardProps {
  columns?: 2 | 3 | 4;
  /** The active project scope's id; applied only where tasks may be shown. */
  scopeProjectId: string | null;
  onOpen: (id: string) => void;
  onAll: () => void;
  onClearScope?: () => void;
}

/**
 * The Recent files widget reading the server itself: it asks only while it is mounted, so a
 * Home without the widget and the conversation view never send a Workspace request for it.
 */
export const HomeFilesCard: React.FC<HomeFilesCardProps> = ({
  columns,
  scopeProjectId,
  onOpen,
  onAll,
  onClearScope,
}) => {
  const { files, hiddenCount, scopeId, isPending, error, hasPartialError, refetch } =
    useHomeRecentFiles(scopeProjectId);

  if (isPending) {
    return (
      <HomeCard title="Recent files" icon={Clock3} action={<HomeLink onClick={onAll}>All files</HomeLink>}>
        <div role="status" aria-label="Loading files" className="min-h-[150px]">
          <FilesPlaceholder />
        </div>
      </HomeCard>
    );
  }

  if (error && files.length === 0 && hiddenCount === 0) {
    return (
      <HomeCard title="Recent files" icon={Clock3} action={<HomeLink onClick={onAll}>All files</HomeLink>}>
        <div className="flex items-center gap-2 pb-2 pt-1">
          <p className="text-[13px] text-fg-2">Couldn’t load your files.</p>
          <button
            type="button"
            onClick={refetch}
            className="text-[13px] font-medium text-primary hover:underline cursor-pointer"
          >
            Try again
          </button>
        </div>
      </HomeCard>
    );
  }

  return (
    <>
      <HomeFiles assets={files} columns={columns} onOpen={onOpen} onAll={onAll} />
      {hasPartialError && (
        <p className="pt-1 text-xs text-fg-3">Some files couldn’t load.</p>
      )}
      {scopeId && hiddenCount > 0 && (
        <p className="flex items-center gap-2 pt-1 text-xs text-fg-3 tabular-nums">
          <span>{hiddenCount} more in other projects</span>
          {onClearScope && (
            <button
              type="button"
              onClick={onClearScope}
              className="font-medium text-primary hover:underline cursor-pointer"
            >
              View all
            </button>
          )}
        </p>
      )}
    </>
  );
};

/** Same height as the loaded cards, so the widget does not jump when they land. */
const FilesPlaceholder: React.FC = () => (
  <div className="min-h-[150px]">
    <div className="h-[108px] rounded-xl bg-muted/60" />
    <div className="mt-2 h-3.5 w-2/3 rounded bg-muted/60" />
    <div className="mt-1.5 h-3 w-1/2 rounded bg-muted/60" />
  </div>
);

/** The widget gallery's picture of Recent files: drawn, never read, so browsing widgets asks nothing. */
export const HomeFilesPreview: React.FC = () => (
  <HomeCard title="Recent files" icon={Clock3}>
    <FilesPlaceholder />
  </HomeCard>
);
