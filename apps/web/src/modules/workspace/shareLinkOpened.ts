import { useEffect, useSyncExternalStore } from 'react';
import { openShareLink, type AssetResponse } from '../../api/clients/workspace';
import { isApiError } from '../../api/errors';
import { useFeatureTransport, useRuntime } from '../../api/RuntimeProvider';
import { asRecord } from '../../lib/frameRecord';
import { registerStoreReset } from '../../store/resetRegistry';
import { useConnectionRestored } from './connectionRestored';
import { accessFrameDelayMs } from './drive/useAssetRecheck';
import {
  clearOpenedLinkHistory,
  forgetOpenedLink,
  nextFallbackLinkId,
  rememberOpenedLink,
} from './shareLinkHistory';

type LinkTransport = Parameters<typeof openShareLink>[0];

/**
 * The file one share link opened, kept in memory for this session only: never storage, never a
 * query key (the link's token is not kept here at all). It names the session epoch and person
 * that opened it, so another session starts without it.
 */
export interface OpenedShareLink {
  linkId: string;
  assetId: string;
  /** The open answer's asset, as the caller sees it through the link. */
  asset: AssetResponse;
  /** The role the link itself gives; the caller may already hold a stronger one. */
  linkRole: string;
  /** When the link ends, as the open answer gave it; null when it never ends by time. */
  expiresAt: string | null;
  epoch: number;
  userId: string;
}

/** Why a file a link opened is open no longer; belongs to the session and person it ended for. */
interface EndedShareLink {
  assetId: string;
  epoch: number;
  userId: string;
  message: string;
}

interface ShareLinkSessionState {
  opened: OpenedShareLink | null;
  ended: EndedShareLink | null;
}

const NOTHING: ShareLinkSessionState = { opened: null, ended: null };
let state = NOTHING;
const listeners = new Set<() => void>();

export const SHARE_LINK_EXPIRED_MESSAGE = 'This share link has expired.';
export const SHARE_LINK_CONNECTION_LOST_MESSAGE =
  'The connection was lost. Open the share link again to see the file.';

// A timeout longer than this wraps to firing at once, so a far-off end is waited out in steps.
export const MAX_TIMER_MS = 2_147_483_647;

/** The end date an ask is under way for: one ask per reached end date, never a loop. */
let askedEndKey: string | null = null;
/** Bumped by every `permission.revoked` frame the shell sees, opened file or not, so a hint
 * landing while the first open is still in flight is not lost when the open lands. */
let revocationHintSeq = 0;
/** The link an after-a-hint ask is in flight for, or null. */
let frameAskInFlightKey: string | null = null;

interface PendingFrameAsk {
  key: string;
  firesAt: number;
  transport: LinkTransport;
}

/** The one coalesced re-ask waiting behind the in-flight ask (or its jitter timer). */
let pendingFrameAsk: PendingFrameAsk | null = null;
let frameAskTimer: ReturnType<typeof setTimeout> | null = null;
let generation = 0;
/** Counts opens, so an answer asked for by an earlier open cannot touch or end a later one. */
let opens = 0;
let leaves = 0;

function emit(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function expiryMs(opened: OpenedShareLink): number | null {
  if (!opened.expiresAt) return null;
  const ms = Date.parse(opened.expiresAt);
  return Number.isNaN(ms) ? null : ms;
}

function isExpired(opened: OpenedShareLink): boolean {
  const expires = expiryMs(opened);
  return expires !== null && expires <= Date.now();
}

/** Names one reached end date of one open tab. */
function endKeyOf(opened: OpenedShareLink): string {
  return `${opened.linkId}|${opened.epoch}|${opened.userId}|${opened.expiresAt}`;
}

/** Ends what the link gave, keeping the why for this epoch and person. */
function endOpenedShareLink(message: string): void {
  if (!state.opened) return;
  state = {
    opened: null,
    ended: {
      assetId: state.opened.assetId,
      epoch: state.opened.epoch,
      userId: state.opened.userId,
      message,
    },
  };
  emit();
}

export function setOpenedShareLink(opened: OpenedShareLink): void {
  askedEndKey = null;
  cancelPendingFrameAsks();
  rememberOpenedLink(opened);
  opens += 1;
  state = { opened, ended: null };
  emit();
}

/**
 * The person chose a Drive section. On arrival by a link Recent is selected already, so choosing it
 * changes no other state: the shell learns from here that the opener must make room.
 */
export function leaveShareLinkOpener(): void {
  leaves += 1;
  emit();
}

/** A number that changes with every `leaveShareLinkOpener`. */
export function useShareLinkLeaves(): number {
  return useSyncExternalStore(subscribe, () => leaves, () => leaves);
}

/** Changes with every store reset, so an answer asked for before a sign-out can tell that it came too late. */
export function shareLinkGeneration(): number {
  return generation;
}

export function resetShareLinkSession(): void {
  generation += 1;
  askedEndKey = null;
  cancelPendingFrameAsks();
  clearOpenedLinkHistory();
  if (state === NOTHING) return;
  state = NOTHING;
  emit();
}

/** Forgets why one file's link ended, when normal access keeps it open. */
export function clearShareLinkEnd(assetId: string): void {
  if (state.ended?.assetId !== assetId) return;
  state = { opened: state.opened, ended: null };
  emit();
}

/** After an unstar succeeds, the link-opened copy must agree: the star is gone for both views. */
export function markOpenedShareLinkUnstarred(assetId: string): void {
  if (state.opened?.assetId !== assetId || !state.opened.asset.isStarred) return;
  state = {
    opened: { ...state.opened, asset: { ...state.opened.asset, isStarred: false } },
    ended: state.ended,
  };
  emit();
}

registerStoreReset(resetShareLinkSession);

/** The link-opened file for this session epoch and person, or null for any other session. */
export function getOpenedShareLink(epoch: number, userId: string): OpenedShareLink | null {
  const opened = state.opened;
  if (!opened || opened.epoch !== epoch || opened.userId !== userId || isExpired(opened)) {
    return null;
  }
  return opened;
}

/** The link-opened file for this session epoch and person, or null for any other session. */
export function useOpenedShareLink(epoch: number, userId: string): OpenedShareLink | null {
  useSyncExternalStore(subscribe, () => state.opened, () => state.opened);
  return getOpenedShareLink(epoch, userId);
}

/** Why this file, opened by a link earlier in this session by this person, is open no longer. */
export function useShareLinkEnd(assetId: string | null, epoch: number, userId: string): string | null {
  const ended = useSyncExternalStore(subscribe, () => state.ended, () => state.ended);
  return ended && ended.assetId === assetId && ended.epoch === epoch && ended.userId === userId
    ? ended.message
    : null;
}

/** Names one opened link in one session, for coalescing its re-asks. */
function linkKeyOf(opened: OpenedShareLink): string {
  return `${opened.linkId}|${opened.epoch}|${opened.userId}`;
}

{}/** Drops the waiting re-ask and its timer. An in-flight ask settles on its own guards. */
function cancelPendingFrameAsks(): void {
  if (frameAskTimer) {
    clearTimeout(frameAskTimer);
    frameAskTimer = null;
  }
  pendingFrameAsk = null;
}

/** Arms the jitter timer for the pending ask; an earlier pending time always stands. */
function armFrameAskTimer(): void {
  if (frameAskTimer) {
    clearTimeout(frameAskTimer);
    frameAskTimer = null;
  }
  const pending = pendingFrameAsk;
  if (!pending) return;
  frameAskTimer = setTimeout(() => {
    frameAskTimer = null;
    runPendingFrameAsk();
  }, Math.max(pending.firesAt - Date.now(), 0));
}

/**
 * Coalesces one hint's re-ask: while an ask for the link is in flight or already waiting,
 * the hints merge into one pending ask and the earliest time wins, broad or narrow alike —
 * the same discipline the asset re-read keeps.
 */
function scheduleFrameAsk(key: string, transport: LinkTransport, delayMs: number): void {
  const at = Date.now() + delayMs;
  if (pendingFrameAsk?.key === key && at >= pendingFrameAsk.firesAt) return;
  pendingFrameAsk = { key, firesAt: at, transport };
  if (frameAskInFlightKey !== key) armFrameAskTimer();
}

function runPendingFrameAsk(): void {
  const pending = pendingFrameAsk;
  pendingFrameAsk = null;
  if (!pending) return;
  const current = state.opened;
  if (!current || linkKeyOf(current) !== pending.key) return;
  startFrameAsk(current, pending.transport);
}

/**
 * Ends what `current` gave, unless an earlier link for the same file still admits: then that
 * link is asked by id and promoted, and only when none survives does the file close.
 */
function endOpenedShareLinkOrFallback(
  current: OpenedShareLink,
  message: string,
  transport: LinkTransport
): void {
  forgetOpenedLink(current.linkId);
  const fallbackId = nextFallbackLinkId(current);
  if (!fallbackId || state.opened?.linkId !== current.linkId) {
    endOpenedShareLink(message);
    return;
  }
  tryFallbackLink(current, fallbackId, message, transport);
}

function tryFallbackLink(
  current: OpenedShareLink,
  fallbackId: string,
  message: string,
  transport: LinkTransport
): void {
  const askedGeneration = generation;
  const askedOpens = opens;
  const sameTab = () =>
    generation === askedGeneration &&
    opens === askedOpens &&
    state.opened?.linkId === current.linkId &&
    state.opened?.epoch === current.epoch &&
    state.opened?.userId === current.userId;
  openShareLink(transport, { linkId: fallbackId })
    .then((answer) => {
      if (!sameTab() || !state.opened) return;
      forgetOpenedLink(fallbackId);
      const answerEnd = answer.link.expiresAt ? Date.parse(answer.link.expiresAt) : NaN;
      if (!Number.isNaN(answerEnd) && answerEnd <= Date.now()) {
        endOpenedShareLinkOrFallback(current, SHARE_LINK_EXPIRED_MESSAGE, transport);
        return;
      }
      askedEndKey = null;
      // A star taken off while the question was out is newer than the answer.
      const unstarred = current.asset.isStarred && !state.opened.asset.isStarred;
      state = {
        opened: {
          ...state.opened,
          linkId: fallbackId,
          asset: unstarred ? { ...answer.asset, isStarred: false } : answer.asset,
          linkRole: answer.link.role,
          expiresAt: answer.link.expiresAt ?? null,
        },
        ended: state.ended,
      };
      emit();
    })
    .catch((err: unknown) => {
      if (!sameTab()) return;
      forgetOpenedLink(fallbackId);
      const refused =
        isApiError(err, 'share_link_revoked') ||
        isApiError(err, 'share_link_expired') ||
        isApiError(err, 'not_found') ||
        isApiError(err, 'permission_denied');
      const nextMessage = isApiError(err, 'share_link_expired')
        ? SHARE_LINK_EXPIRED_MESSAGE
        : message;
      if (refused) {
        endOpenedShareLinkOrFallback(current, nextMessage, transport);
      } else {
        endOpenedShareLink(nextMessage);
      }
    });
}

/**
 * The server sends `share_link.revoked` for a revoke and also when the link now gives less (a lower
 * role, an earlier end). The token is not kept, so the new access cannot be asked for by token:
 * what the link gave ends here unless an earlier link for the same file still admits.
 */
function endShareLink(frame: unknown, transport: LinkTransport): void {
  const obj = asRecord(frame);
  const event = obj?.type === 'event' ? asRecord(obj.event) : null;
  const data = event?.type === 'share_link.revoked' ? asRecord(event.data) : null;
  if (!data || !state.opened || data.shareLinkId !== state.opened.linkId) return;
  const current = state.opened;
  endOpenedShareLinkOrFallback(
    current,
    data.reason === 'revoked'
      ? 'This share link was revoked.'
      : data.reason === 'asset_trashed'
        ? 'This file is in Trash. Open the link again after it is restored.'
        : 'This share link was changed. Open it again to see the file.',
    transport
  );
}

/** Takes a fresh open answer into the opened copy: asset, link role and end date together. */
function applyShareLinkAnswer(
  current: OpenedShareLink,
  answer: Awaited<ReturnType<typeof openShareLink>>
): void {
  if (!state.opened) return;
  // A star taken off while the question was out is newer than the answer.
  const unstarred = current.asset.isStarred && !state.opened.asset.isStarred;
  state = {
    opened: {
      ...state.opened,
      asset: unstarred ? { ...answer.asset, isStarred: false } : answer.asset,
      linkRole: answer.link.role,
      expiresAt: answer.link.expiresAt ?? null,
    },
    ended: state.ended,
  };
  emit();
}

/**
 * Whether one `permission.revoked` hint can reach the opened file: it names this asset, this
 * asset's Space, or neither (a bare hint — the frame is never the decision, the re-ask is).
 */
function frameAsksShareLinkRecheck(frame: unknown, opened: OpenedShareLink): boolean {
  const obj = asRecord(frame);
  if (obj?.type !== 'event') return false;
  const event = asRecord(obj.event);
  if (event?.type !== 'permission.revoked') return false;
  const data = asRecord(event.data);
  const frameAssetId = data && typeof data.assetId === 'string' ? data.assetId : null;
  if (frameAssetId !== null && frameAssetId !== opened.assetId) return false;
  const frameSpaceId = data && typeof data.spaceId === 'string' ? data.spaceId : null;
  const openedSpaceId = opened.asset.space?.id ?? null;
  if (frameSpaceId !== null && openedSpaceId !== null && frameSpaceId !== openedSpaceId) return false;
  return true;
}

/** Whether a frame is a `permission.revoked` hint, whatever it names. */
function isPermissionRevokedFrame(frame: unknown): boolean {
  const obj = asRecord(frame);
  if (obj?.type !== 'event') return false;
  return asRecord(obj.event)?.type === 'permission.revoked';
}

/** How many `permission.revoked` frames the shell has seen; see `revocationHintSeq`. */
export function shareLinkRevocationHintSeq(): number {
  return revocationHintSeq;
}

/**
 * Asks again by link id for one hint. Answered keeps the file (the link still admits, or its
 * end moved); refused ends what the link gave (or falls back to an earlier link). A hint that
 * arrived while this ask was in flight is not dropped: it waits as the one pending follow-up
 * and runs when this ask settles. Any other failure leaves the file as it is and still runs
 * that follow-up once; the reconnect path ends the link view on its own.
 */
function startFrameAsk(current: OpenedShareLink, transport: LinkTransport): void {
  const key = linkKeyOf(current);
  frameAskInFlightKey = key;
  const askedGeneration = generation;
  const askedOpens = opens;
  const sameTab = () =>
    generation === askedGeneration &&
    opens === askedOpens &&
    state.opened?.linkId === current.linkId &&
    state.opened?.epoch === current.epoch &&
    state.opened?.userId === current.userId;
  const settled = () => {
    if (frameAskInFlightKey === key) frameAskInFlightKey = null;
  };
  const dropPending = () => {
    if (pendingFrameAsk?.key === key) pendingFrameAsk = null;
  };
  openShareLink(transport, { linkId: current.linkId })
    .then((answer) => {
      settled();
      if (!sameTab() || !state.opened) {
        dropPending();
        return;
      }
      const answerEnd = answer.link.expiresAt ? Date.parse(answer.link.expiresAt) : NaN;
      if (!Number.isNaN(answerEnd) && answerEnd <= Date.now()) {
        dropPending();
        endOpenedShareLinkOrFallback(current, SHARE_LINK_EXPIRED_MESSAGE, transport);
        return;
      }
      askedEndKey = null;
      applyShareLinkAnswer(current, answer);
      if (pendingFrameAsk?.key === key) armFrameAskTimer();
    })
    .catch((err: unknown) => {
      settled();
      if (!sameTab()) {
        dropPending();
        return;
      }
      if (
        isApiError(err, 'share_link_revoked') ||
        isApiError(err, 'not_found') ||
        isApiError(err, 'permission_denied')
      ) {
        dropPending();
        endOpenedShareLinkOrFallback(current, 'This share link was revoked.', transport);
      } else if (isApiError(err, 'share_link_expired')) {
        dropPending();
        endOpenedShareLinkOrFallback(current, SHARE_LINK_EXPIRED_MESSAGE, transport);
      } else if (pendingFrameAsk?.key === key) {
        armFrameAskTimer();
      }
    });
}

/**
 * A revocation hint for the opened file: the creator may have lost the right to share, which
 * no tuple of this person's names. The ask waits out the frame's jitter first — narrow for a
 * frame naming this asset, broad for a Space or bare hint — so a burst spreads its re-reads.
 */
function recheckOpenedShareLink(frame: unknown, transport: LinkTransport): void {
  const current = state.opened;
  if (!current || !frameAsksShareLinkRecheck(frame, current)) return;
  const delay = accessFrameDelayMs(frame, current.assetId, Math.random, current.asset.space?.id ?? null);
  if (delay === null) return;
  scheduleFrameAsk(linkKeyOf(current), transport, delay);
}

/** Asks again by link id at once, for a hint that landed while the opening was in flight. */
export function recheckOpenedShareLinkNow(transport: LinkTransport): void {
  const current = state.opened;
  if (!current) return;
  scheduleFrameAsk(linkKeyOf(current), transport, 0);
}

/**
 * Follows the link's end for as long as the shell is there, whichever module is on screen: its
 * frames, missed frames after a drop or a resync, and its end by time. Why it ended is forgotten once
 * another file, or none, is the active one.
 */
export function useShareLinkEnds(activeAssetId: string | null): void {
  const ws = useRuntime().ws;
  const transport = useFeatureTransport('workspace');
  const opened = useSyncExternalStore(subscribe, () => state.opened, () => state.opened);
  const ended = useSyncExternalStore(subscribe, () => state.ended, () => state.ended);

  useEffect(() => {
    if (ended && ended.assetId !== activeAssetId) clearShareLinkEnd(ended.assetId);
  }, [ended, activeAssetId]);

  useEffect(() => {
    if (!ws) return;
    return ws.onFrame((frame) => {
      if (isPermissionRevokedFrame(frame)) revocationHintSeq += 1;
      endShareLink(frame, transport);
      recheckOpenedShareLink(frame, transport);
    });
  }, [ws, transport]);

  // True unmount only: the frame effect above re-runs whenever the transport object is
  // recreated, and cancelling there would drop a hint re-ask still waiting out its jitter.
  useEffect(
    () => () => {
      cancelPendingFrameAsks();
    },
    []
  );

  // Frames may be lost from here: what the link gave ends, and normal access alone keeps the file.
  useConnectionRestored(() => endOpenedShareLink(SHARE_LINK_CONNECTION_LOST_MESSAGE));

  useEffect(() => {
    if (!opened?.expiresAt) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The stored end date may be stale: the link may have been extended, or had its date taken
    // off, since it opened. So at the end, ask again by id before closing. Still open means
    // stay and take the new date; refused or unreachable means close, as before. No polling:
    // this runs only when the timer, a wake, or a focus says the end was reached.
    const check = () => {
      const current = state.opened;
      if (!current || !isExpired(current)) return;
      const endKey = endKeyOf(current);
      if (askedEndKey === endKey) return;
      askedEndKey = endKey;
      const askedGeneration = generation;
      const askedOpens = opens;
      const sameTab = () =>
        generation === askedGeneration &&
        opens === askedOpens &&
        state.opened?.linkId === current.linkId &&
        state.opened?.epoch === current.epoch &&
        state.opened?.userId === current.userId;
      openShareLink(transport, { linkId: current.linkId })
        .then((answer) => {
          if (!sameTab() || !state.opened) return;
          // The server's new end date is one this browser already counts as past (its clock
          // runs ahead): end the view as expired, as before the re-ask existed, instead of
          // asking again at once.
          const answerEnd = answer.link.expiresAt ? Date.parse(answer.link.expiresAt) : NaN;
          if (!Number.isNaN(answerEnd) && answerEnd <= Date.now()) {
            endOpenedShareLinkOrFallback(current, SHARE_LINK_EXPIRED_MESSAGE, transport);
            return;
          }
          askedEndKey = null;
          applyShareLinkAnswer(current, answer);
        })
        .catch((err: unknown) => {
          if (!sameTab()) return;
          endOpenedShareLinkOrFallback(
            current,
            isApiError(err, 'share_link_revoked')
              ? 'This share link was revoked.'
              : SHARE_LINK_EXPIRED_MESSAGE,
            transport
          );
        });
    };
    const schedule = () => {
      // This end date was asked about: arm nothing, also after the effect ran again. The answer
      // restarts this effect or ends the view, and a zero-delay timer would only spin until then.
      if (state.opened && askedEndKey === endKeyOf(state.opened)) return;
      clearTimeout(timer);
      const expires = state.opened ? expiryMs(state.opened) : null;
      if (expires === null) return;
      const delay = Math.min(Math.max(expires - Date.now(), 0), MAX_TIMER_MS);
      timer = setTimeout(() => {
        check();
        if (state.opened) schedule();
      }, delay);
    };
    check();
    if (state.opened) schedule();
    // Timers stand still while the computer sleeps: back on the page, the wait is measured again.
    const onReturn = () => {
      if (document.visibilityState !== 'visible') return;
      check();
      if (state.opened) schedule();
    };
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
    };
  }, [opened, transport]);
}
