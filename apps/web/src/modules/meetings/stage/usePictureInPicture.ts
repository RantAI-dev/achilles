import { useCallback, useEffect, type RefObject } from 'react';

type PictureInPictureDocument = Document & { pictureInPictureEnabled?: boolean };
type MediaSessionWithActions = {
  setActionHandler?: (action: string, handler: (() => void) | null) => void;
};

// Chrome calls this action when the user leaves a tab during a video call. Not in every TS lib.
const ENTER_PIP_ACTION = 'enterpictureinpicture';

export function isPictureInPictureSupported(): boolean {
  return typeof document !== 'undefined' && (document as PictureInPictureDocument).pictureInPictureEnabled === true;
}

/** The video to float: the shared screen when there is one, else the main person's camera. */
export function findMainVideo(root: HTMLElement | null): HTMLVideoElement | null {
  if (!root) return null;
  return (
    root.querySelector<HTMLVideoElement>('[data-slot="screen"] video') ??
    root.querySelector<HTMLVideoElement>('[data-slot="main"] video')
  );
}

/**
 * Picture in picture for the stage under `rootRef` (the box that holds the stage). `enter` floats
 * the main video and resolves false when there is no video or the browser refuses. With `active`,
 * the browser's own enter-on-leave action (Chrome, Google Meet) is handled too; it is removed when
 * `active` turns false or the component unmounts. Browsers without the action throw on
 * setActionHandler, so the registration is wrapped.
 */
export function usePictureInPicture(
  rootRef: RefObject<HTMLElement | null>,
  active = false
): { supported: boolean; enter: () => Promise<boolean> } {
  const enter = useCallback(async (): Promise<boolean> => {
    const video = findMainVideo(rootRef.current);
    if (!video || !isPictureInPictureSupported()) return false;
    try {
      await video.requestPictureInPicture();
      return true;
    } catch {
      return false;
    }
  }, [rootRef]);

  useEffect(() => {
    if (!active || typeof navigator === 'undefined') return;
    const mediaSession = (navigator as { mediaSession?: MediaSessionWithActions }).mediaSession;
    if (typeof mediaSession?.setActionHandler !== 'function') return;
    try {
      mediaSession.setActionHandler(ENTER_PIP_ACTION, () => {
        void enter();
      });
    } catch {
      return;
    }
    return () => {
      try {
        mediaSession.setActionHandler?.(ENTER_PIP_ACTION, null);
      } catch {
        // The browser dropped the action already; nothing to remove.
      }
    };
  }, [active, enter]);

  return { supported: isPictureInPictureSupported(), enter };
}
