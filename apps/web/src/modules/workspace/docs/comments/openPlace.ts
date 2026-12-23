// Which comment a notification asked for, until the document that holds it takes it up. The shell
// loads this file, so it imports nothing of the editor.
import { create } from 'zustand';
import { registerStoreReset } from '../../../../store/resetRegistry';

/** A browser with the old screen never takes the request up, so it does not wait for ever. */
const WAITS_MS = 60_000;

interface Request {
  assetId: string;
  commentId: string;
  at: number;
}

export const useCommentRequest = create<{ request: Request | null }>(() => ({ request: null }));

registerStoreReset(() => useCommentRequest.setState({ request: null }));

export function askForComment(assetId: string, commentId: string): void {
  useCommentRequest.setState({ request: { assetId, commentId, at: Date.now() } });
}

/** The comment asked for on this document, once. */
export function takeCommentRequest(assetId: string): string | null {
  const { request } = useCommentRequest.getState();
  if (request?.assetId !== assetId) return null;
  useCommentRequest.setState({ request: null });
  return Date.now() - request.at < WAITS_MS ? request.commentId : null;
}
