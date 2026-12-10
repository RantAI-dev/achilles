import { afterEach, describe, expect, it } from 'bun:test';
import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { readThemePreference, resolveDark, setThemePreference, useApplyTheme } from '../themePreference';

/** A stand-in for the device setting that tests can flip, like switching macOS to dark at sunset. */
function fakeDevice(dark: boolean) {
  const listeners = new Set<() => void>();
  const mq = {
    get matches() {
      return dark;
    },
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  };
  window.matchMedia = (() => mq) as unknown as typeof window.matchMedia;
  return {
    set(next: boolean) {
      dark = next;
      listeners.forEach((l) => l());
    },
  };
}

const useTheme = (initial: boolean) => {
  const [dark, setDark] = useState(initial);
  useApplyTheme(dark, setDark);
  return dark;
};

afterEach(() => {
  window.localStorage.clear();
  document.documentElement.classList.remove('dark');
});

describe('theme preference', () => {
  it('resolves system against the device and the fixed choices against themselves', () => {
    expect(resolveDark('system', true)).toBe(true);
    expect(resolveDark('system', false)).toBe(false);
    expect(resolveDark('dark', false)).toBe(true);
    expect(resolveDark('light', true)).toBe(false);
  });

  it('falls back to the older dark flag until a choice is saved', () => {
    expect(readThemePreference(true)).toBe('dark');
    expect(readThemePreference(false)).toBe('light');
    window.localStorage.setItem('achilles:theme', 'system');
    expect(readThemePreference(false)).toBe('system');
  });

  it('follows the device while set to system, without a reload', () => {
    const device = fakeDevice(false);
    act(() => setThemePreference('system'));
    const { result } = renderHook(() => useTheme(false));
    expect(result.current).toBe(false);
    act(() => device.set(true));
    expect(result.current).toBe(true);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    act(() => device.set(false));
    expect(result.current).toBe(false);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('ignores the device once light or dark is picked, and saves the pick', () => {
    const device = fakeDevice(true);
    act(() => setThemePreference('light'));
    const { result } = renderHook(() => useTheme(true));
    expect(result.current).toBe(false);
    act(() => device.set(false));
    act(() => device.set(true));
    expect(result.current).toBe(false);
    expect(window.localStorage.getItem('achilles:theme')).toBe('light');
  });
});
