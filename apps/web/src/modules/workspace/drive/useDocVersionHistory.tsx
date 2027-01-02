import { Component, Suspense, useRef, useState, type ReactNode } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import type { AssetResponse } from '../../../api/clients/workspace';
import { isRefused } from '../../../api/errors';
import { VersionHistoryPanel } from '../../../components/version-history/VersionHistoryPanel';
import { LazyLoadBoundary } from '../../../components/lazy/LazyLoadBoundary';
import { lazyWithRetry } from '../../../lib/lazyLoad';
import { useOwnRestore } from '../docs/docSessions';
import { useShowsDocScreen, useShowsSheetScreen } from '../docs/liveEditor';

const DocVersionPreview = lazyWithRetry(() => import('../docs/DocVersionPreview'));
const SheetVersionPreview = lazyWithRetry(() => import('../sheets/live/SheetVersionPreview'));

/** A version that cannot be drawn must not take the panel, and the way to restore it, with it. */
class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <p role="alert">{"This version can't be shown here. You can still restore it."}</p> : this.props.children;
  }
}

/** The sheet whose tab is selected on the sheet screen, which tells it in no other way. */
function openSheetId(): string | undefined {
  const tab = document.querySelector('[data-sheet-screen] [role="tab"][aria-selected="true"]');
  return tab?.id.slice(tab.id.indexOf('-tab-') + '-tab-'.length);
}

/**
 * The open file's version history: whether the header offers it, and the panel. It is for an editor
 * of a Doc, or of a Sheet on the new sheet screen, which is the one that shows the saved sheet, as
 * the normal read says (`canRename`, which a share link does not raise), and a refused
 * re-read takes it away though it keeps the old answer. The panel closes with another file or person
 * (`screenKey`) and with the right, unless it is the panel that is saying the right is gone.
 */
export function useDocVersionHistory(screenKey: string, asset: AssetResponse | undefined, readError: unknown) {
  const { canAccess, route } = useAccess();
  const live = useShowsDocScreen(asset, readError);
  const liveSheet = useShowsSheetScreen(asset, readError);
  const allowed = Boolean(
    asset &&
      (asset.kind === 'doc' || liveSheet) &&
      asset.access.canRename &&
      !asset.trashedAt &&
      !isRefused(readError) &&
      canAccess('docs.versions'),
  );
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const [openSheet, setOpenSheet] = useState<string>();
  const opener = useRef<{ button: HTMLElement; bar: HTMLElement | null } | null>(null);
  // The button goes with the right to edit, so focus then goes to the header's next control.
  const finalFocus = useRef({
    get current(): HTMLElement | null {
      const from = opener.current;
      return from?.button.isConnected ? from.button : (from?.bar?.querySelector('button') ?? null);
    },
  }).current;
  const ownRestore = useOwnRestore(asset, live || liveSheet);
  const open = openFor === screenKey && (allowed || refused);
  // While rendering, so the panel never asks about a file or a person it was not opened for.
  if (openFor !== null && !open) setOpenFor(null);

  return {
    onOpen: allowed
      ? (from: HTMLElement) => {
          opener.current = { button: from, bar: from.parentElement };
          setRefused(false);
          setOpenSheet(openSheetId());
          setOpenFor(screenKey);
        }
      : undefined,
    panel: asset && (
      <VersionHistoryPanel
        key={screenKey}
        assetId={asset.id}
        noun={asset.kind === 'sheet' ? 'sheet' : 'document'}
        title={asset.title}
        open={open}
        onOpenChange={(next) => {
          if (!next) setOpenFor(null);
        }}
        finalFocus={finalFocus}
        onAccessRefused={() => setRefused(true)}
        {...ownRestore}
        renderPreview={(state) => (
          <PreviewBoundary>
            <LazyLoadBoundary compact resetKey={screenKey} label="this version">
            <Suspense
              fallback={
                <p role="status" className="text-sm text-muted-foreground">
                  Loading version…
                </p>
              }
            >
              {asset.kind === 'sheet' ? (
                <SheetVersionPreview state={state} openSheet={openSheet} />
              ) : (
                <DocVersionPreview assetId={asset.id} state={state} prototypeNote={!live && route('workspace.doc') === 'demo'} />
              )}
            </Suspense>
            </LazyLoadBoundary>
          </PreviewBoundary>
        )}
      />
    ),
  };
}
