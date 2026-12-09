import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useInlineError } from '../CallControls';

afterEach(() => {
  cleanup();
});

describe('useInlineError', () => {
  it('shows a failure and clears it after the time is up', async () => {
    const { result } = renderHook(() => useInlineError(30));
    expect(result.current.message).toBeNull();

    act(() => result.current.report('Could not change the device'));
    expect(result.current.message).toBe('Could not change the device');

    await waitFor(() => expect(result.current.message).toBeNull());
  });

  it('restarts the time when a second failure comes in', async () => {
    const { result } = renderHook(() => useInlineError(60));
    act(() => result.current.report('first'));
    await new Promise((resolve) => setTimeout(resolve, 40));
    act(() => result.current.report('second'));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(result.current.message).toBe('second');
  });
});
