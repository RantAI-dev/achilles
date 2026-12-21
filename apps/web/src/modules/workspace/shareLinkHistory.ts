import type { OpenedShareLink } from './shareLinkOpened';

/**
 * The links opened for one session file, newest first: the fallback when the current link is
 * refused but an earlier link for the same file still admits. Memory only, cleared with the
 * session, never a token — only ids the person already opened in this session.
 */
let historyKey: string | null = null;
let linkIds: string[] = [];

type OpenedLinkRef = Pick<OpenedShareLink, 'assetId' | 'epoch' | 'userId' | 'linkId'>;

function historyKeyOf(opened: OpenedLinkRef): string {
  return `${opened.assetId}|${opened.epoch}|${opened.userId}`;
}

export function rememberOpenedLink(opened: OpenedLinkRef): void {
  const key = historyKeyOf(opened);
  if (historyKey !== key) {
    historyKey = key;
    linkIds = [];
  }
  linkIds = [opened.linkId, ...linkIds.filter((id) => id !== opened.linkId)].slice(0, 8);
}

export function forgetOpenedLink(linkId: string): void {
  linkIds = linkIds.filter((id) => id !== linkId);
}

/** The newest earlier link for the same file and session, once `current` is forgotten. */
export function nextFallbackLinkId(current: OpenedLinkRef): string | null {
  if (historyKey !== historyKeyOf(current)) return null;
  return linkIds.find((id) => id !== current.linkId) ?? null;
}

export function clearOpenedLinkHistory(): void {
  historyKey = null;
  linkIds = [];
}
