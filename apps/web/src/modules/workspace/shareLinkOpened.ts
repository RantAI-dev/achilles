import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { AssetResponse } from '../../api/clients/workspace';
import { useRuntime } from '../../api/RuntimeProvider';
import { asRecord } from '../../lib/frameRecord';
import { registerStoreReset } from '../../store/resetRegistry';

/**
 * The file one share link opened, kept in memory for this session only: never storage, never a
 * query key, never a log line or toast (the link's token is not kept here at all). The record
 * names the session epoch and person that opened it, so another session — a persona switch or
 * a sign-out, both of which reset these stores — starts without it.
 */
export interface OpenedShareLink {
  linkId: string;
  assetId: string;
  /** The open answer's asset, as the caller sees it through the link. */
  asset: AssetResponse;
  epoch: number;
  userId: string;
}

/** What the Workspace module shows after a revocation closed the file it opened. */
export interface RevokedShareLinkNotice {
  assetId: string;
  title: string;
}

interface ShareLinkSessionState {
  opened: OpenedShareLink | null;
  revokedNotice: RevokedShareLinkNotice | null;
}

let state: ShareLinkSessionState = { opened: null, revokedNotice: null };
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

export function getOpenedShareLink(): OpenedShareLink | null {
  return state.opened;
}

export function setOpenedShareLink(opened: OpenedShareLink): void {
  state = { opened, revokedNotice: null };
  emit();
}

export function clearOpenedShareLink(): void {
  if (state.opened === null) return;
  state = { ...state, opened: null };
  emit();
}

export function setRevokedShareLinkNotice(notice: RevokedShareLinkNotice): void {
  state = { ...state, revokedNotice: notice };
  emit();
}

export function clearRevokedShareLinkNotice(): void {
  if (state.revokedNotice === null) return;
  state = { ...state, revokedNotice: null };
  emit();
}

export function resetShareLinkSession(): void {
  if (state.opened === null && state.revokedNotice === null) return;
  state = { opened: null, revokedNotice: null };
  emit();
}

registerStoreReset(resetShareLinkSession);

/** The link-opened file for this session epoch and person, or null for any other session. */
export function useOpenedShareLink(epoch: number, userId: string): OpenedShareLink | null {
  const opened = useSyncExternalStore(subscribe, () => state.opened, () => state.opened);
  return opened && opened.epoch === epoch && opened.userId === userId ? opened : null;
}

/** The revoked-link notice of this session, or null. */
export function useRevokedShareLinkNotice(): RevokedShareLinkNotice | null {
  return useSyncExternalStore(subscribe, () => state.revokedNotice, () => state.revokedNotice);
}

/** One `share_link.revoked` frame's payload: the link and asset it names, never a token. */
export interface ShareLinkRevokedFrame {
  shareLinkId: string;
  assetId: string;
}

/** Parses an incoming socket frame into a share-link revocation, or null if unrelated. */
export function parseShareLinkRevokedFrame(frame: unknown): ShareLinkRevokedFrame | null {
  const obj = asRecord(frame);
  if (!obj || obj.type !== 'event') return null;
  const event = asRecord(obj.event);
  if (!event || event.type !== 'share_link.revoked') return null;
  const data = asRecord(event.data);
  if (!data || typeof data.shareLinkId !== 'string' || typeof data.assetId !== 'string') return null;
  return { shareLinkId: data.shareLinkId, assetId: data.assetId };
}

/** Calls `onRevoked` for every share-link revocation frame the client's socket delivers. */
export function useShareLinkRevokedFrames(onRevoked: (frame: ShareLinkRevokedFrame) => void): void {
  const ws = useRuntime().ws;
  const latest = useRef(onRevoked);
  latest.current = onRevoked;
  useEffect(() => {
    if (!ws) return;
    return ws.onFrame((frame) => {
      const parsed = parseShareLinkRevokedFrame(frame);
      if (parsed) latest.current(parsed);
    });
  }, [ws]);
}
