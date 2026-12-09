import { afterEach, describe, expect, it, mock } from 'bun:test';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import type { MediaParticipantState } from '../../../../api/media/mediaSession';
import { useActiveSpeaker } from '../useActiveSpeaker';
import { useElementSize } from '../useElementSize';
import { usePictureInPicture } from '../usePictureInPicture';
import { useStageViewState } from '../useStageViewState';
import { DEFAULT_STAGE_VIEW } from '../stageLayout';

afterEach(() => {
  cleanup();
  delete (document as { pictureInPictureEnabled?: boolean }).pictureInPictureEnabled;
  delete (navigator as { mediaSession?: unknown }).mediaSession;
});

function person(identity: string, extra: Partial<MediaParticipantState> = {}): MediaParticipantState {
  return {
    identity,
    userId: identity,
    isLocal: false,
    micOn: true,
    cameraOn: true,
    screenSharing: false,
    isSpeaking: false,
    handRaised: false,
    ...extra,
  };
}

describe('useActiveSpeaker', () => {
  it('holds a speaker who has spoken for holdMs, and ignores a short sound', async () => {
    const holdMs = 40;
    const { result, rerender } = renderHook(
      ({ speakers }: { speakers: string[] }) =>
        useActiveSpeaker(
          ['ana', 'budi'].map((id) => person(id, { isSpeaking: speakers.includes(id) })),
          holdMs
        ),
      { initialProps: { speakers: ['budi'] } }
    );
    expect(result.current).toBeNull();
    rerender({ speakers: [] });
    await act(() => new Promise((r) => setTimeout(r, holdMs + 20)));
    expect(result.current).toBeNull();

    rerender({ speakers: ['budi'] });
    await waitFor(() => expect(result.current).toBe('budi'));
  });

  it('keeps the last speaker after they stop talking', async () => {
    const holdMs = 20;
    const { result, rerender } = renderHook(
      ({ speaking }: { speaking: boolean }) =>
        useActiveSpeaker([person('ana', { isSpeaking: speaking })], holdMs),
      { initialProps: { speaking: true } }
    );
    await waitFor(() => expect(result.current).toBe('ana'));
    rerender({ speaking: false });
    await act(() => new Promise((r) => setTimeout(r, holdMs + 20)));
    expect(result.current).toBe('ana');
  });

  it('ignores the local participant', async () => {
    const { result } = renderHook(() => useActiveSpeaker([person('me', { isLocal: true, isSpeaking: true })], 10));
    await act(() => new Promise((r) => setTimeout(r, 30)));
    expect(result.current).toBeNull();
  });
});

describe('useStageViewState', () => {
  it('starts from the default and toggles a pin on and off', () => {
    const { result } = renderHook(() => useStageViewState());
    expect(result.current.view).toEqual(DEFAULT_STAGE_VIEW);
    act(() => result.current.togglePin('ana'));
    expect(result.current.view.pinnedIdentity).toBe('ana');
    act(() => result.current.togglePin('budi'));
    expect(result.current.view.pinnedIdentity).toBe('budi');
    act(() => result.current.togglePin('budi'));
    expect(result.current.view.pinnedIdentity).toBeNull();
  });

  it('sets the mode and hides self', () => {
    const { result } = renderHook(() => useStageViewState());
    act(() => result.current.setMode('gallery'));
    act(() => result.current.setHideSelf(true));
    expect(result.current.view).toEqual({ mode: 'gallery', pinnedIdentity: null, hideSelf: true });
  });
});

describe('useElementSize', () => {
  it('reports 0 x 0 without ResizeObserver and never throws', () => {
    const original = globalThis.ResizeObserver;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = undefined;
    try {
      const { result } = renderHook(() => {
        const { ref, size } = useElementSize<HTMLDivElement>();
        return { ref, size };
      });
      const node = document.createElement('div');
      act(() => result.current.ref(node));
      expect(result.current.size).toEqual({ width: 0, height: 0 });
    } finally {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = original;
    }
  });
});

describe('usePictureInPicture', () => {
  function Harness({ active }: { active: boolean }) {
    const root = useRef<HTMLDivElement | null>(null);
    const pip = usePictureInPicture(root, active);
    return (
      <div ref={root}>
        <div data-slot="main">
          <video />
        </div>
        <span data-testid="supported">{pip.supported ? 'yes' : 'no'}</span>
        <button type="button" onClick={() => void pip.enter()}>
          Float
        </button>
      </div>
    );
  }

  it('is unsupported unless the document says picture in picture is enabled', () => {
    const { getByTestId } = render(<Harness active={false} />);
    expect(getByTestId('supported').textContent).toBe('no');
  });

  it('requests picture in picture on the main video when supported', async () => {
    (document as { pictureInPictureEnabled?: boolean }).pictureInPictureEnabled = true;
    const request = mock(async () => {});
    const original = HTMLVideoElement.prototype.requestPictureInPicture;
    HTMLVideoElement.prototype.requestPictureInPicture = request as never;
    try {
      const { getByTestId, getByRole } = render(<Harness active={false} />);
      expect(getByTestId('supported').textContent).toBe('yes');
      getByRole('button', { name: 'Float' }).click();
      await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    } finally {
      HTMLVideoElement.prototype.requestPictureInPicture = original;
    }
  });

  it('registers the enter-on-leave action while active, and removes it after', () => {
    const handlers = new Map<string, (() => void) | null>();
    (navigator as { mediaSession?: unknown }).mediaSession = {
      setActionHandler: (action: string, handler: (() => void) | null) => handlers.set(action, handler),
    };
    const { unmount } = render(<Harness active />);
    expect(typeof handlers.get('enterpictureinpicture')).toBe('function');
    unmount();
    expect(handlers.get('enterpictureinpicture')).toBeNull();
  });

  it('does not throw when the browser rejects the action', () => {
    (navigator as { mediaSession?: unknown }).mediaSession = {
      setActionHandler: () => {
        throw new TypeError('unsupported action');
      },
    };
    expect(() => render(<Harness active />)).not.toThrow();
  });
});
