import React from 'react';
import { ArrowUpRight, Link2, Unlink } from 'lucide-react';
import type { ItemResourceLinkResponse, ResourceRef } from '../../../../api/clients/work/resources';
import type { Access } from '../../../../api/access';
import { Button } from '../../../../components/ui/button';
import { cn } from '../../../../lib/cn';
import type { AchillesContextValue } from '../../../../store/types';
import { resolveSourceOpenTarget, sourceModuleAccessible } from '../../workCommands/sourceNavigation';

const SOURCE_MODULE_LABELS: Record<string, string> = {
  chat: 'Chat',
  meetings: 'Meetings',
  workspace: 'Workspace',
  mail: 'Mail',
  base: 'Base',
  calendar: 'Calendar',
};

const PART_LABELS: Record<string, string> = {
  message: 'message',
  action_item: 'action item',
  thread: 'thread',
  block: 'block',
  attachment: 'attachment',
  comment: 'comment',
  record: 'record',
};

export function sourceLabel(source: ResourceRef | null | undefined): string {
  if (!source) return 'Resource';
  const module = SOURCE_MODULE_LABELS[source.sourceModule] ?? source.sourceModule;
  if (source.partType) {
    return `${module} · ${PART_LABELS[source.partType] ?? source.partType}`;
  }
  return `${module} · ${source.resourceType}`;
}

export interface ServerResourceRowProps {
  row: ItemResourceLinkResponse;
  source: ResourceRef;
  app: Pick<AchillesContextValue, 'setActiveModule' | 'openWorkspaceAsset'>;
  access: Pick<Access, 'canAccess'>;
  detachable: boolean;
  unlinking: boolean;
  onUnlink: () => void;
}

export const ServerResourceRow: React.FC<ServerResourceRowProps> = ({
  row,
  source,
  app,
  access,
  detachable,
  unlinking,
  onUnlink,
}) => {
  const title = row.title ?? 'Untitled resource';
  const label = sourceLabel(source);
  const target = resolveSourceOpenTarget(source, app);
  const targetAccessible = sourceModuleAccessible(target, access);
  const openable = Boolean(
    target &&
      row.hasOpenAccess &&
      targetAccessible &&
      target.kind !== 'unavailable' &&
      target.open,
  );
  const unavailable = Boolean(
    target &&
      row.hasOpenAccess &&
      targetAccessible &&
      target.kind === 'unavailable',
  );

  return (
    <li className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-background px-2.5 py-2 text-[13px]">
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-xs text-fg-3">
          <Link2 className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{row.relation === 'origin' ? 'Source' : 'Linked'}</span>
          <span aria-hidden="true">·</span>
          <span>{label}</span>
        </span>
        <span className="block truncate font-medium text-foreground">{title}</span>
      </span>
      {openable && target && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`${target.label} ${title}`}
          title={target.detail}
          onClick={() => target.open?.()}
          className="max-md:h-11"
        >
          <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
          {target.label}
        </Button>
      )}
      {unavailable && target && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled
          aria-label={`${target.label} ${title}`}
          title={target.detail}
          className="max-md:h-11"
        >
          {target.label}
        </Button>
      )}
      {detachable && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`Unlink ${title}`}
          title="Unlink reference (keeps the work item and the source)"
          disabled={unlinking}
          onClick={onUnlink}
          className={cn('max-md:h-11')}
        >
          <Unlink className="h-3.5 w-3.5" aria-hidden="true" />
          Unlink
        </Button>
      )}
    </li>
  );
};
