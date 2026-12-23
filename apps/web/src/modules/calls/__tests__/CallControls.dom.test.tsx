import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useInlineError } from '../CallControls';

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

const pass = (ms: number) => act(() => void jest.advanceTimersByTime(ms));

describe('useInlineError', () => {
  it('shows a failure and clears it after the time is up', () => {
    const { result } = renderHook(() => useInlineError(30));
    expect(result.current.message).toBeNull();

    act(() => result.current.report('Could not change the device'));
    pass(29);
    expect(result.current.message).toBe('Could not change the device');

    pass(1);
    expect(result.current.message).toBeNull();
  });

  it('restarts the time when a second failure comes in', () => {
    const { result } = renderHook(() => useInlineError(60));
    act(() => result.current.report('first'));
    pass(40);
    act(() => result.current.report('second'));
    pass(59);
    expect(result.current.message).toBe('second');

    pass(1);
    expect(result.current.message).toBeNull();
  });
});
