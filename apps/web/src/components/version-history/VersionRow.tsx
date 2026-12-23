import React from 'react';
import type { DocumentVersion } from '../../api/clients/docVersions';
import { formatVersionTime } from './versionTime';

/** A version's title and what is under it: a named one has its time and who named it. */
export function versionLabels(version: DocumentVersion): { title: string; detail: string } {
  const time = formatVersionTime(version.createdAt);
  if (version.name === null) return { title: time, detail: 'Automatic' };
  return { title: version.name, detail: version.namedBy ? `${time} · ${version.namedBy.displayName}` : time };
}

export const VersionRow: React.FC<{
  version: DocumentVersion;
  chosen: boolean;
  onChoose: (version: DocumentVersion) => void;
}> = ({ version, chosen, onChoose }) => {
  const { title, detail } = versionLabels(version);
  return (
    <li>
      <button
        type="button"
        aria-current={chosen ? 'true' : undefined}
        data-focus={`row:${version.id}`}
        onClick={() => onChoose(version)}
        className="flex w-full cursor-pointer items-start gap-2 rounded-md px-3 py-2 text-left outline-none transition-colors duration-150 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40 aria-[current=true]:bg-accent"
      >
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-foreground tabular-nums [overflow-wrap:anywhere]">{title}</span>
          <span className="block text-xs text-muted-foreground tabular-nums [overflow-wrap:anywhere]">{detail}</span>
        </span>
        {version.isCurrent && (
          <span className="shrink-0 rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-muted-foreground">
            Current
          </span>
        )}
      </button>
    </li>
  );
};
