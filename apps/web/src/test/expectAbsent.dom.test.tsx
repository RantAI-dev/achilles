import { describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';
import { expectAbsent } from './expectAbsent';

function failureOf(fn: () => void): { message: string; elapsedMs: number } {
  const start = performance.now();
  try {
    fn();
  } catch (error) {
    return {
      message: error instanceof Error ? error.message : String(error),
      elapsedMs: performance.now() - start,
    };
  }
  throw new Error('expected the callback to throw, but it returned');
}

describe('expectAbsent', () => {
  it('passes when the queried node is absent', () => {
    render(<button>Call</button>);
    expectAbsent(screen.queryByRole('button', { name: 'Email' }));
    expectAbsent(null);
  });

  it('passes inside waitFor-style retries once the node is gone', async () => {
    const { waitFor } = await import('@testing-library/react');
    const { rerender } = render(<button>Call</button>);
    rerender(<span>gone</span>);
    await waitFor(() => expectAbsent(screen.queryByRole('button', { name: 'Call' })));
  });

  it('fails fast with a short message when the node is present', () => {
    render(<button>Call</button>);
    const present = screen.queryByRole('button', { name: 'Call' });
    const { message, elapsedMs } = failureOf(() => expectAbsent(present));
    expect(elapsedMs).toBeLessThan(1000);
    expect(message).toContain('<button>');
    expect(message).toContain('Call');
    expect(message.length).toBeLessThan(300);
  });

  it('fails fast for a non-node value without printing it', () => {
    const secret = { marker: 'do-not-print-this-whole-object' };
    const { message, elapsedMs } = failureOf(() => expectAbsent(secret));
    expect(elapsedMs).toBeLessThan(1000);
    expect(message).not.toContain('do-not-print-this-whole-object');
  });
});
