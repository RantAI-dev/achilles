import { useEffect, useSyncExternalStore } from 'react';
import type { AssetResponse } from '../../api/clients/workspace';
import { useRuntime } from '../../api/RuntimeProvider';
import { asRecord } from '../../lib/frameRecord';
import { registerStoreReset } from '../../store/resetRegistry';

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
  epoch: number;
  userId: string;
}

/** Why a file a link opened is open no longer; the open view of that file shows `message`. */
interface EndedShareLink {
  assetId: string;
  message: string;
}

interface ShareLinkSessionState {
  opened: OpenedShareLink | null;
  ended: EndedShareLink | null;
}

const NOTHING: ShareLinkSessionState = { opened: null, ended: null };
let state = NOTHING;
const listeners = new Set<() => void>();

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

export function setOpenedShareLink(opened: OpenedShareLink): void {
  state = { opened, ended: null };
  emit();
}

export function resetShareLinkSession(): void {
  if (state === NOTHING) return;
  state = NOTHING;
  emit();
}

registerStoreReset(resetShareLinkSession);

/** The link-opened file for this session epoch and person, or null for any other session. */
export function useOpenedShareLink(epoch: number, userId: string): OpenedShareLink | null {
  const opened = useSyncExternalStore(subscribe, () => state.opened, () => state.opened);
  return opened && opened.epoch === epoch && opened.userId === userId ? opened : null;
}

/** Why this file, opened by a link earlier in the session, is open no longer, or null. */
export function useShareLinkEnd(assetId: string | null): string | null {
  const ended = useSyncExternalStore(subscribe, () => state.ended, () => state.ended);
  return ended && ended.assetId === assetId ? ended.message : null;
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
  state = {
    opened: null,
    ended: {
      assetId: state.opened.assetId,
      message:
        data.reason === 'revoked'
          ? 'This share link was revoked.'
          : 'This share link was changed. Open it again to see the file.',
    },
  };
  emit();
}

/** Follows the link's end for as long as the shell is there, whichever module is on screen. */
export function useShareLinkEnds(): void {
  const ws = useRuntime().ws;
  useEffect(() => ws?.onFrame(endShareLink), [ws]);
}
