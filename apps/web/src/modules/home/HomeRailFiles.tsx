import React from 'react';
import { ArrowRight, Sparkles } from 'lucide-react';
import { Tooltip } from '../../components/ui/tooltip';
import { AssetKindIcon, ModifiedLabel } from '../workspace/drive/driveCells';
import { HOVER_SPARKLE_BTN } from './homeUi';
import { useHomeRecentFiles } from './useHomeRecentFiles';

interface HomeRailFilesProps {
  /** The active project scope; applied only where tasks may be shown. */
  scopeProjectId: string | null;
  scopeProjectName: string | null;
  onOpen: (id: string) => void;
  onSummarize: (title: string) => void;
  onClearScope: () => void;
  onAll: () => void;
}

/** The conversation rail's Files tab: the same server list as the widget, six at a time. */
export const HomeRailFiles: React.FC<HomeRailFilesProps> = ({
  scopeProjectId,
  scopeProjectName,
  onOpen,
  onSummarize,
  onClearScope,
  onAll,
}) => {
  const { files, hiddenCount, scopeId, isPending, error, hasPartialError, refetch } =
    useHomeRecentFiles(scopeProjectId);
  const shown = files.slice(0, 6);

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Recent Files
        </h2>
        <button
          type="button"
          onClick={onAll}
          className="text-xs font-medium text-muted-foreground hover:text-foreground transition-colors inline-flex items-center gap-1 cursor-pointer"
        >
          <span>All files</span>
          <ArrowRight className="h-3 w-3" />
        </button>
      </div>

      <div className="rounded-xl border border-border bg-card divide-y divide-border overflow-hidden">
        {isPending ? (
          <div role="status" aria-label="Loading files" className="px-3.5 py-6 text-center text-sm text-muted-foreground">
            Loading files…
          </div>
        ) : error && files.length === 0 && hiddenCount === 0 ? (
          <div className="px-3.5 py-6 text-center text-sm text-muted-foreground space-y-2">
            <p>Couldn’t load your files.</p>
            <button
              type="button"
              onClick={refetch}
              className="text-xs font-medium text-primary hover:underline cursor-pointer"
            >
              Try again
            </button>
          </div>
        ) : shown.length === 0 ? (
          <div className="px-3.5 py-6 text-center text-sm text-muted-foreground space-y-2">
            <p>
              {scopeId && scopeProjectName
                ? `No files linked to ${scopeProjectName} yet.`
                : 'No accessible files yet.'}
            </p>
            {scopeId && hiddenCount > 0 && (
              <button
                type="button"
                onClick={onClearScope}
                className="text-xs font-medium text-primary hover:underline cursor-pointer"
              >
                Show all projects
              </button>
            )}
          </div>
        ) : (
          shown.map((asset) => (
            <div
              key={asset.id}
              className="group px-3.5 py-2.5 hover:bg-muted/35 flex items-center justify-between gap-2 transition-colors"
            >
              <button
                type="button"
                onClick={() => onOpen(asset.id)}
                className="flex-1 min-w-0 flex items-center gap-2.5 text-left cursor-pointer"
              >
                <AssetKindIcon kind={asset.kind} />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground truncate">{asset.title}</p>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    {asset.space && (
                      <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground truncate max-w-[140px]">
                        {asset.space.name}
                      </span>
                    )}
                    <ModifiedLabel
                      updatedAt={asset.updatedAt}
                      className="text-[11px] text-muted-foreground tabular-nums shrink-0"
                    />
                  </div>
                </div>
              </button>

              <Tooltip content="Summarize with Copilot" side="left">
                <button
                  type="button"
                  aria-label={`Summarize ${asset.title} with Copilot`}
                  onClick={() => onSummarize(asset.title)}
                  className={HOVER_SPARKLE_BTN}
                >
                  <Sparkles className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            </div>
          ))
        )}
        {hasPartialError && files.length > 0 && (
          <div className="px-3.5 py-2 bg-muted/20 text-xs text-muted-foreground">
            Some files couldn’t load.
          </div>
        )}
        {scopeId && shown.length > 0 && hiddenCount > 0 && (
          <div className="px-3.5 py-2 bg-muted/20 text-xs text-muted-foreground flex items-center justify-between gap-2 tabular-nums">
            <span>{hiddenCount} more in other projects</span>
            <button
              type="button"
              onClick={onClearScope}
              className="font-medium text-primary hover:underline cursor-pointer shrink-0"
            >
              View all
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
