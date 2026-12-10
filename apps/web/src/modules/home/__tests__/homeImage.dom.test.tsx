import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import { MAX_SIDE, applyUpload, fitWithin } from '../homeImage';
import { useHomePrefs } from '../homePrefs';

const fakeFile = new File(['x'], 'a.jpg', { type: 'image/jpeg' });

describe('fitWithin', () => {
  it('caps the width of a wide picture', () => {
    expect(fitWithin(3200, 1600)).toEqual({ width: MAX_SIDE, height: 800 });
  });
  it('caps the height of a tall picture too, keeping its proportions', () => {
    expect(fitWithin(1000, 4000)).toEqual({ width: 400, height: MAX_SIDE });
  });
  it('never scales a small picture up', () => {
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
  });
});

describe('a background that cannot be saved', () => {
  const real = Object.getOwnPropertyDescriptor(window, 'localStorage')!;
  /** The real storage with writes refused, as when the browser's quota is used up. */
  const fillUp = () => {
    const store = window.localStorage;
    const full = {
      getItem: (k: string) => store.getItem(k),
      removeItem: (k: string) => store.removeItem(k),
      setItem: () => {
        throw new DOMException('full', 'QuotaExceededError');
      },
    };
    Object.defineProperty(window, 'localStorage', { value: full, configurable: true });
  };
  const restore = () => Object.defineProperty(window, 'localStorage', real);
  beforeEach(() => window.localStorage.clear());
  afterEach(restore);

  it('keeps the previous background in state and storage, and says why', async () => {
    const { result } = renderHook(() => useHomePrefs('u1'));
    act(() => {
      expect(result.current.setImage('data:image/jpeg;base64,OLD')).toBe(true);
    });
    expect(result.current.art).toBe('custom');
    expect(result.current.image).toBe('data:image/jpeg;base64,OLD');

    act(() => result.current.setArt('aegean'));
    fillUp();
    const messages: string[] = [];
    let ok = true;
    await act(async () => {
      ok = await applyUpload(fakeFile, {
        shrink: async () => 'data:image/jpeg;base64,HUGE',
        setImage: result.current.setImage,
        notify: (m) => messages.push(m),
      });
    });
    restore();

    expect(ok).toBe(false);
    expect(messages).toEqual(['Image too large to save in this browser']);
    expect(result.current.art).toBe('aegean');
    expect(result.current.image).toBe('data:image/jpeg;base64,OLD');
    expect(window.localStorage.getItem('achilles.home.image.v1.u1')).toBe('data:image/jpeg;base64,OLD');
    expect(window.localStorage.getItem('achilles.home.art.v1.u1')).toBe('aegean');
  });

  it('switches to the image once it is saved', async () => {
    const { result } = renderHook(() => useHomePrefs('u2'));
    const messages: string[] = [];
    await act(async () => {
      await applyUpload(fakeFile, { shrink: async () => 'data:NEW', setImage: result.current.setImage, notify: (m) => messages.push(m) });
    });
    expect(result.current.art).toBe('custom');
    expect(messages).toEqual(['Background updated']);
  });
});
