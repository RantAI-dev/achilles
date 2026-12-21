import { openShareLink } from '../../api/clients/workspace';
import { isApiError } from '../../api/errors';
import { forgetOpenedLink, hasOpenedLink, nextFallbackLinkId } from './shareLinkHistory';
import {
  SHARE_LINK_EXPIRED_MESSAGE,
  endOpenedShareLink,
  getCurrentOpenedShareLink,
  getShareLinkOpenCount,
  promoteFallbackShareLink,
  recheckOpenedShareLinkNow,
  shareLinkGeneration,
  shareLinkRevocationHintSeq,
  type LinkTransport,
  type OpenedShareLink,
} from './shareLinkOpened';

/**
 * The fallback walk for a refused link: probe the links opened earlier in this session for
 * the same file, newest first, and promote the first that still admits. A link the server
 * revokes mid-probe is evicted from history at once (see `endShareLink`) and never promoted;
 * a hint landing mid-probe is counted and rechecks the promoted link. A transient probe
 * failure keeps its candidate in history and moves on; only a refused candidate is forgotten.
 */
let fallbackProbeInFlight = false;

export function isFallbackProbeInFlight(): boolean {
  return fallbackProbeInFlight;
}

/**
 * Ends what `current` gave, unless an earlier link for the same file still admits: then that
 * link is asked by id and promoted, and only when none survives does the file close.
 */
export function endOpenedShareLinkOrFallback(
  current: OpenedShareLink,
  message: string,
  transport: LinkTransport
): void {
  forgetOpenedLink(current.linkId);
  // A walk is already probing for this file; it owns the ending, and any hint that landed
  // meanwhile is counted there rather than queued against the refused link.
  if (fallbackProbeInFlight) return;
  probeNextFallback(current, message, transport, new Set());
}

function probeNextFallback(
  current: OpenedShareLink,
  message: string,
  transport: LinkTransport,
  attempted: Set<string>
): void {
  const fallbackId = nextFallbackLinkId(current, attempted);
  if (!fallbackId || getCurrentOpenedShareLink()?.linkId !== current.linkId) {
    endOpenedShareLink(message);
    return;
  }
  tryFallbackLink(current, fallbackId, message, transport, attempted);
}

function tryFallbackLink(
  current: OpenedShareLink,
  fallbackId: string,
  message: string,
  transport: LinkTransport,
  attempted: Set<string>
): void {
  attempted.add(fallbackId);
  const probedHintSeq = shareLinkRevocationHintSeq();
  fallbackProbeInFlight = true;
  const askedGeneration = shareLinkGeneration();
  const askedOpens = getShareLinkOpenCount();
  const sameTab = () =>
    shareLinkGeneration() === askedGeneration &&
    getShareLinkOpenCount() === askedOpens &&
    getCurrentOpenedShareLink()?.linkId === current.linkId &&
    getCurrentOpenedShareLink()?.epoch === current.epoch &&
    getCurrentOpenedShareLink()?.userId === current.userId;
  openShareLink(transport, { linkId: fallbackId })
    .then((answer) => {
      fallbackProbeInFlight = false;
      if (!sameTab() || !getCurrentOpenedShareLink()) return;
      // Revoked while the probe was out: the eviction wins over the stale answer.
      if (!hasOpenedLink(fallbackId)) {
        probeNextFallback(current, message, transport, attempted);
        return;
      }
      const answerEnd = answer.link.expiresAt ? Date.parse(answer.link.expiresAt) : NaN;
      if (!Number.isNaN(answerEnd) && answerEnd <= Date.now()) {
        forgetOpenedLink(fallbackId);
        probeNextFallback(current, SHARE_LINK_EXPIRED_MESSAGE, transport, attempted);
        return;
      }
      // Promoted links stay in history: a third link opened later falls back to them too.
      promoteFallbackShareLink(current, fallbackId, answer);
      if (shareLinkRevocationHintSeq() !== probedHintSeq) {
        recheckOpenedShareLinkNow(transport);
      }
    })
    .catch((err: unknown) => {
      fallbackProbeInFlight = false;
      if (!sameTab()) return;
      const refused =
        isApiError(err, 'share_link_revoked') ||
        isApiError(err, 'share_link_expired') ||
        isApiError(err, 'not_found') ||
        isApiError(err, 'permission_denied');
      const nextMessage = isApiError(err, 'share_link_expired')
        ? SHARE_LINK_EXPIRED_MESSAGE
        : message;
      // Only a refusal forgets the candidate; a transient failure keeps it for a later retry
      // and the walk moves on to older links instead of closing the file.
      if (refused) forgetOpenedLink(fallbackId);
      probeNextFallback(current, nextMessage, transport, attempted);
    });
}
