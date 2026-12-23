import React from 'react';
import type { FileVersion } from '../../../api/clients/fileVersionTypes';
import { keptUntilLine, versionDetail, versionTitle } from './fileVersionFacts';

const BADGE = 'shrink-0 rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-muted-foreground';

export const FileVersionRow: React.FC<{
  version: FileVersion;
  /** Its filename differs from the version before it. */
  newName: boolean;
  chosen: boolean;
  onChoose: (version: FileVersion) => void;
}> = ({ version, newName, chosen, onChoose }) => {
  const keptUntil = keptUntilLine(version);
  return (
    <li>
      <button
        type="button"
        aria-current={chosen ? 'true' : undefined}
        data-focus={`row:${version.id}`}
        onClick={() => onChoose(version)}
        className="flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-3 py-2 text-left outline-none transition-colors duration-150 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40 aria-[current=true]:bg-accent"
      >
        <span className="flex w-full flex-wrap items-center gap-x-2 gap-y-1">
          <span className="mr-auto text-sm font-medium text-foreground tabular-nums">{versionTitle(version)}</span>
          {version.isCurrent && <span className={BADGE}>Current</span>}
          {version.isPinned && <span className={BADGE}>Kept forever</span>}
        </span>
        {newName && <span className="text-xs text-foreground [overflow-wrap:anywhere]">{version.filename}</span>}
        <span className="text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere]">{versionDetail(version)}</span>
        {version.restoredFromVersion !== null && (
          <span className="text-xs text-muted-foreground">Restored from version {version.restoredFromVersion}</span>
        )}
        {keptUntil && <span className="text-xs text-muted-foreground tabular-nums">{keptUntil}</span>}
      </button>
    </li>
  );
};
