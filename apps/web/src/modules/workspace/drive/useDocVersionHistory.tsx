import { lazy, Suspense, useRef, useState } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import type { AssetResponse } from '../../../api/clients/workspace';
import { isRefused } from '../../../api/errors';
import { VersionHistoryPanel } from '../../../components/version-history/VersionHistoryPanel';

const DocVersionPreview = lazy(() => import('../docs/DocVersionPreview'));

/**
 * The open file's version history: whether the header offers it, and the panel. It is for an editor
 * of a Doc as the normal read says (`canRename`, which a share link does not raise), and a refused
 * re-read takes it away though it keeps the old answer. The panel closes with another file or person
 * (`screenKey`) and with the right, unless it is the panel that is saying the right is gone.
 */
export function useDocVersionHistory(screenKey: string, asset: AssetResponse | undefined, readError: unknown) {
  const { canAccess, route } = useAccess();
  const allowed = Boolean(
    asset &&
      asset.kind === 'doc' &&
      asset.access.canRename &&
      !asset.trashedAt &&
      !isRefused(readError) &&
      canAccess('docs.versions'),
  );
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const open = openFor === screenKey && (allowed || refused);
  // While rendering, so the panel never asks about a file or a person it was not opened for.
  if (openFor !== null && !open) setOpenFor(null);

  return {
    onOpen: allowed
      ? (from: HTMLElement) => {
          opener.current = from;
          setRefused(false);
          setOpenFor(screenKey);
        }
      : undefined,
    panel: asset && (
      <VersionHistoryPanel
        key={screenKey}
        assetId={asset.id}
        title={asset.title}
        open={open}
        onOpenChange={(next) => {
          if (!next) setOpenFor(null);
        }}
        finalFocus={opener}
        onAccessRefused={() => setRefused(true)}
        renderPreview={(state) => (
          <Suspense
            fallback={
              <p role="status" className="text-sm text-muted-foreground">
                Loading version…
              </p>
            }
          >
            <DocVersionPreview assetId={asset.id} state={state} prototypeNote={route('workspace.doc') === 'demo'} />
          </Suspense>
        )}
      />
    ),
  };
}
