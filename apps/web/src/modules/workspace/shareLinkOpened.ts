import { useEffect, useSyncExternalStore } from 'react';
import { openShareLink, type AssetResponse } from '../../api/clients/workspace';
import { isApiError } from '../../api/errors';
import { useFeatureTransport, useRuntime } from '../../api/RuntimeProvider';
import { asRecord } from '../../lib/frameRecord';
import { registerStoreReset } from '../../store/resetRegistry';
import { useConnectionRestored } from './connectionRestored';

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
/** The link an after-a-hint ask is under way for: hints arriving together ask once. */
let frameAskKey: string | null = null;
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
  frameAskKey = null;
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
  frameAskKey = null;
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

/**
 * The server sends `share_link.revoked` for a revoke and also when the link now gives less (a lower
 * role, an earlier end). The token is not kept, so the new access cannot be asked for: in each case
 * what the link gave ends here, and the person opens the link again.
 */
function endShareLink(frame: unknown): void {
  const obj = asRecord(frame);
  const event = obj?.type === 'event' ? asRecord(obj.event) : null;
  const data = event?.type === 'share_link.revoked' ? asRecord(event.data) : null;
  if (!data || !state.opened || data.shareLinkId !== state.opened.linkId) return;
  endOpenedShareLink(
    data.reason === 'revoked'
      ? 'This share link was revoked.'
      : data.reason === 'asset_trashed'
        ? 'This file is in Trash. Open the link again after it is restored.'
        : 'This share link was changed. Open it again to see the file.'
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

/**
 * A revocation hint for the opened file: the creator may have lost the right to share, which
 * no tuple of this person's names. Ask again by link id — answered keeps the file (the link
 * still admits, or its end moved), refused ends what the link gave. Any other failure leaves
 * the file as it is; the reconnect path ends the link view on its own.
 */
function recheckOpenedShareLink(
  frame: unknown,
  transport: Parameters<typeof openShareLink>[0]
): void {
  const current = state.opened;
  if (!current || !frameAsksShareLinkRecheck(frame, current)) return;
  const key = `${current.linkId}|${current.epoch}|${current.userId}`;
  if (frameAskKey === key) return;
  frameAskKey = key;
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
      if (frameAskKey === key) frameAskKey = null;
      if (!sameTab() || !state.opened) return;
      const answerEnd = answer.link.expiresAt ? Date.parse(answer.link.expiresAt) : NaN;
      if (!Number.isNaN(answerEnd) && answerEnd <= Date.now()) {
        endOpenedShareLink(SHARE_LINK_EXPIRED_MESSAGE);
        return;
      }
      askedEndKey = null;
      applyShareLinkAnswer(current, answer);
    })
    .catch((err: unknown) => {
      if (frameAskKey === key) frameAskKey = null;
      if (!sameTab()) return;
      if (
        isApiError(err, 'share_link_revoked') ||
        isApiError(err, 'not_found') ||
        isApiError(err, 'permission_denied')
      ) {
        endOpenedShareLink('This share link was revoked.');
      } else if (isApiError(err, 'share_link_expired')) {
        endOpenedShareLink(SHARE_LINK_EXPIRED_MESSAGE);
      }
    });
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
    const offFrame = ws.onFrame((frame) => {
      endShareLink(frame);
      recheckOpenedShareLink(frame, transport);
    });
    return offFrame;
  }, [ws, transport]);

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
            endOpenedShareLink(SHARE_LINK_EXPIRED_MESSAGE);
            return;
          }
          askedEndKey = null;
          applyShareLinkAnswer(current, answer);
        })
        .catch((err: unknown) => {
          if (!sameTab()) return;
          endOpenedShareLink(
            isApiError(err, 'share_link_revoked')
              ? 'This share link was revoked.'
              : SHARE_LINK_EXPIRED_MESSAGE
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
