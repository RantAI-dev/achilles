import { useEffect, useState } from 'react';

export type CameraPreview =
  | { state: 'off' | 'starting' | 'unavailable'; stream: null }
  | { state: 'on'; stream: MediaStream };

/**
 * The camera before joining, as Google Meet shows it. The stream stops when the camera is turned
 * off or the view closes, so the call opens its own; a refused or missing camera reads unavailable.
 */
export function useCameraPreview(on: boolean): CameraPreview {
  const [preview, setPreview] = useState<CameraPreview>({ state: on ? 'starting' : 'off', stream: null });

  useEffect(() => {
    if (!on) {
      setPreview({ state: 'off', stream: null });
      return;
    }
    const getUserMedia = globalThis.navigator?.mediaDevices?.getUserMedia?.bind(globalThis.navigator.mediaDevices);
    if (!getUserMedia) {
      setPreview({ state: 'unavailable', stream: null });
      return;
    }
    let cancelled = false;
    let stream: MediaStream | null = null;
    setPreview({ state: 'starting', stream: null });
    getUserMedia({ video: true }).then(
      (s) => {
        stream = s;
        if (cancelled) s.getTracks().forEach((t) => t.stop());
        else setPreview({ state: 'on', stream: s });
      },
      () => {
        if (!cancelled) setPreview({ state: 'unavailable', stream: null });
      }
    );
    return () => {
      cancelled = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [on]);

  return preview;
}
