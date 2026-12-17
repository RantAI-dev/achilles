import React, { useCallback, useEffect, useRef, useState } from 'react';
import { formatMutationError, formatUserFacingError, isApiError } from '../../api/errors';
import { useOpenShareLink } from '../../api/queries/useWorkspaceShareLinks';
import { useSessionEpoch } from '../../api/RuntimeProvider';
import { AchillesLoader } from '../../components/ui/AchillesLoader';
import { Button } from '../../components/ui/button';
import { useAchilles } from '../../store/AchillesContext';
import { setOpenedShareLink } from './shareLinkOpened';

/** The open refusals that name the link itself: the server's message is the page's text. */
const REFUSED_CODES = new Set(['share_link_expired', 'share_link_revoked', 'not_found', 'permission_denied']);

type OpenerPhase =
  | { kind: 'opening' }
  | { kind: 'refused'; message: string }
  | { kind: 'failed'; message: string };

interface ShareLinkOpenerProps {
  token: string;
  /** Drops the opener from the shell once the file is open or the visitor heads to the Drive. */
  onOpened: () => void;
}

/**
 * Opens one share link from the address, once per visit. While it runs the loader shows; the
 * answer's file is kept in session memory only, and the address becomes `/workspace` by
 * replacement, so the token leaves the address bar and the history.
 */
export const ShareLinkOpener: React.FC<ShareLinkOpenerProps> = ({ token, onOpened }) => {
  const { currentUser, setActiveAssetId, setActiveModule } = useAchilles();
  const epoch = useSessionEpoch();
  const openLink = useOpenShareLink();
  const [phase, setPhase] = useState<OpenerPhase>({ kind: 'opening' });
  const startedRef = useRef(false);

  const goToWorkspace = useCallback(() => {
    window.history.replaceState(null, '', '/workspace');
    setActiveModule('workspace');
    onOpened();
  }, [onOpened, setActiveModule]);

  const open = useCallback(async () => {
    try {
      const opened = await openLink.mutateAsync({ token });
      setOpenedShareLink({
        linkId: opened.link.id,
        assetId: opened.asset.id,
        asset: opened.asset,
        linkRole: opened.link.role,
        expiresAt: opened.link.expiresAt ?? null,
        epoch,
        userId: currentUser.id,
      });
      setActiveAssetId(opened.asset.id);
      goToWorkspace();
    } catch (err) {
      if (isApiError(err) && REFUSED_CODES.has(err.code)) {
        setPhase({ kind: 'refused', message: formatMutationError(err) });
      } else {
        setPhase({ kind: 'failed', message: formatUserFacingError(err, 'This link could not be opened. Try again.') });
      }
    }
  }, [currentUser.id, epoch, goToWorkspace, openLink, setActiveAssetId, token]);

  // Once per visit, also under a double mount: the guard ref survives the remount's effects.
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void open();
  }, [open]);

  if (phase.kind === 'opening') {
    return <AchillesLoader label="Opening link" className="h-full w-full bg-background" />;
  }

  return (
    <div className="h-full flex flex-col items-center justify-center gap-4 bg-background px-6 text-center">
      <p role="alert" className="text-sm font-medium text-foreground">
        {phase.message}
      </p>
      {phase.kind === 'refused' ? (
        <Button type="button" variant="outline" size="md" onClick={goToWorkspace}>
          Go to Workspace
        </Button>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="md"
          onClick={() => {
            setPhase({ kind: 'opening' });
            startedRef.current = false;
            void open();
          }}
        >
          Try again
        </Button>
      )}
    </div>
  );
};
