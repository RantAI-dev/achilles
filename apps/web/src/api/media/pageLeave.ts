/**
 * Disconnects the room when the page really goes away. livekit-client's own `disconnectOnPageLeave`
 * also listens to `beforeunload`, which a browser fires for a file download too, while the page
 * stays: downloading a recording or an attachment threw the person out of the meeting.
 */
export function disconnectOnPageHide(
  room: { disconnect(): Promise<void> },
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> | undefined = globalThis.window
): () => void {
  if (typeof target?.addEventListener !== 'function') return () => {};
  const onPageHide = () => void room.disconnect();
  target.addEventListener('pagehide', onPageHide);
  return () => target.removeEventListener('pagehide', onPageHide);
}
