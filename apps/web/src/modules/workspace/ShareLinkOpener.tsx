import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { formatMutationError, formatUserFacingError, isApiError } from '../../api/errors';
import { useOpenShareLink } from '../../api/queries/useWorkspaceShareLinks';
import { useFeatureTransport, useSessionEpoch } from '../../api/RuntimeProvider';
import { AchillesLoader } from '../../components/ui/AchillesLoader';
import { Button } from '../../components/ui/button';
import { useAchilles } from '../../store/AchillesContext';
import {
  recheckOpenedShareLinkNow,
  setOpenedShareLink,
  shareLinkGeneration,
  shareLinkRevocationHintSeq,
} from './shareLinkOpened';

/** The open refusals that name the link itself: the server's message is the page's text. */
const REFUSED_CODES = new Set(['share_link_expired', 'share_link_revoked', 'not_found', 'permission_denied']);

/** The server's text for this code is a bare "Not found.", which does not help who followed a link. */
const UNKNOWN_LINK = 'This share link does not work. Ask the person who sent it for a new link.';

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
  // An answer landing after its opener left, the session changed person, or a newer attempt
  // started must do nothing at all: no store write, no address or module change, no phase.
  const mountedRef = useRef(false);
  const attemptRef = useRef(0);
  const liveSessionRef = useRef({ epoch, userId: currentUser.id });
  liveSessionRef.current = { epoch, userId: currentUser.id };
  // The mutation object changes identity as it runs; the stable calls are kept here instead, so
  // an attempt starting never re-runs the mount effect and sends a second request.
  const mutateRef = useRef(openLink.mutateAsync);
  const resetRef = useRef(openLink.reset);
  mutateRef.current = openLink.mutateAsync;
  resetRef.current = openLink.reset;
  const transport = useFeatureTransport('workspace');
  const transportRef = useRef(transport);
  transportRef.current = transport;

  // A layout effect ends with the commit that removes the opener; a plain one ends later.
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const goToWorkspace = useCallback(() => {
    window.history.replaceState(null, '', '/workspace');
    setActiveModule('workspace');
    onOpened();
  }, [onOpened, setActiveModule]);

  const open = useCallback(async () => {
    const startSession = liveSessionRef.current;
    const startGeneration = shareLinkGeneration();
    const attempt = (attemptRef.current += 1);
    const isCurrent = () =>
      mountedRef.current &&
      attemptRef.current === attempt &&
      shareLinkGeneration() === startGeneration &&
      liveSessionRef.current.epoch === startSession.epoch &&
      liveSessionRef.current.userId === startSession.userId;
    // A revocation hint landing while this open is in flight finds no opened file yet; the
    // count below catches it when the answer lands, and the just-opened link is re-asked.
    const startHintSeq = shareLinkRevocationHintSeq();
    try {
      const opened = await mutateRef.current({ token });
      if (!isCurrent()) return;
      setOpenedShareLink({
        linkId: opened.link.id,
        assetId: opened.asset.id,
        asset: opened.asset,
        linkRole: opened.link.role,
        expiresAt: opened.link.expiresAt ?? null,
        epoch: startSession.epoch,
        userId: startSession.userId,
      });
      if (shareLinkRevocationHintSeq() !== startHintSeq) {
        recheckOpenedShareLinkNow(transportRef.current);
      }
      setActiveAssetId(opened.asset.id);
      goToWorkspace();
    } catch (err) {
      if (!isCurrent()) return;
      if (isApiError(err) && REFUSED_CODES.has(err.code)) {
        // No retry names this link again; the token leaves the mutation cache at once.
        resetRef.current();
        setPhase({ kind: 'refused', message: err.code === 'not_found' ? UNKNOWN_LINK : formatMutationError(err) });
      } else {
        setPhase({ kind: 'failed', message: formatUserFacingError(err, 'This link could not be opened. Try again.') });
      }
    }
  }, [goToWorkspace, setActiveAssetId, token]);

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
      <p role="alert" className="max-w-md text-sm font-medium text-foreground">
        {phase.message}
      </p>
      {phase.kind === 'failed' ? (
        <>
          <Button type="button" variant="outline" size="md" onClick={goToWorkspace}>
            Go to Workspace
          </Button>
          <Button
            type="button"
            variant="outline"
            size="md"
            onClick={() => {
              setPhase({ kind: 'opening' });
              void open();
            }}
          >
            Try again
          </Button>
        </>
      ) : (
        <Button type="button" variant="outline" size="md" onClick={goToWorkspace}>
          Go to Workspace
        </Button>
      )}
    </div>
  );
};
