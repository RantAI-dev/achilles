import { Suspense, useState } from 'react';
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { lazyWithRetry } from '../../../lib/lazyLoad';
import { LazyLoadBoundary } from '../../lazy/LazyLoadBoundary';

afterEach(() => cleanup());

const CHUNK_MESSAGE = 'Failed to fetch dynamically imported module: /assets/Module-AbC123.js';

/** A loader that fails `failures` times, then resolves `Stub`. */
// The meetings harness mirrors MeetingLayer wiring (slot portal plus boundary) with a
// controllable loader, because MeetingLayer's own loader is not injectable in tests.
describe('a lazy module that fails to load', () => {
  it('shows Try again inside the meetings slot without taking the shell down, then loads on retry', async () => {
    const user = userEvent.setup();
    let attempts = 0;
    const MeetingsStub = () => <p>Meetings module loaded</p>;
    const loadMeetings = () => {
      attempts += 1;
      return attempts < 2
        ? Promise.reject(new Error(CHUNK_MESSAGE))
        : Promise.resolve({ default: MeetingsStub });
    };
    const LazyMeetings = lazyWithRetry(loadMeetings);

    const Harness = () => {
      const [slot, setSlot] = useState<HTMLDivElement | null>(null);
      const [away, setAway] = useState(false);
      return (
        <div>
          <nav>
            <button type="button" onClick={() => setAway(true)}>
              Work elsewhere
            </button>
            {away && <p>Elsewhere</p>}
          </nav>
          <main>
            <div ref={setSlot} data-meeting-slot="" className="h-full w-full" />
          </main>
          <LazyLoadBoundary resetKey="meetings" portalTarget={slot} label="meetings">
            <Suspense fallback={null}>
              <LazyMeetings />
            </Suspense>
          </LazyLoadBoundary>
        </div>
      );
    };
    const { container } = render(<Harness />);
    const slot = container.querySelector('[data-meeting-slot]') as HTMLElement;
    expect(slot).toBeTruthy();

    const alert = await within(slot).findByRole('alert');
    expect(alert.textContent).toContain("Couldn't load meetings");
    // The shell around the slot is still alive: navigation outside the slot works.
    await user.click(screen.getByRole('button', { name: 'Work elsewhere' }));
    expect(screen.getByText('Elsewhere')).toBeTruthy();

    await user.click(within(slot).getByRole('button', { name: 'Try again' }));
    // The real MeetingsModule portals itself into the slot; the stub renders inline.
    expect(await screen.findByText('Meetings module loaded')).toBeTruthy();
    expect(attempts).toBe(2);
  });

  it('keeps navigation and sibling state working around a failed shell module', async () => {
    const user = userEvent.setup();
    let attempts = 0;
    const FlakyStub = () => <p>Flaky module loaded</p>;
    const loadFlaky = () => {
      attempts += 1;
      return attempts < 2
        ? Promise.reject(new Error(CHUNK_MESSAGE))
        : Promise.resolve({ default: FlakyStub });
    };
    const LazyFlaky = lazyWithRetry(loadFlaky);

    const Harness = () => {
      const [page, setPage] = useState<'home' | 'flaky'>('flaky');
      const [count, setCount] = useState(0);
      return (
        <div>
          <nav>
            <button type="button" onClick={() => setPage('home')}>
              Home
            </button>
            <button type="button" onClick={() => setPage('flaky')}>
              Flaky
            </button>
            <button type="button" onClick={() => setCount((n) => n + 1)}>
              Sibling counter {count}
            </button>
          </nav>
          <LazyLoadBoundary resetKey={page}>
            <Suspense fallback={<p role="status">Loading…</p>}>
              {page === 'home' ? <p>Home module</p> : <LazyFlaky />}
            </Suspense>
          </LazyLoadBoundary>
        </div>
      );
    };
    render(<Harness />);

    expect(await screen.findByRole('alert')).toBeTruthy();
    // Sibling state outside the boundary survives the failure.
    await user.click(screen.getByRole('button', { name: 'Sibling counter 0' }));
    expect(screen.getByRole('button', { name: 'Sibling counter 1' })).toBeTruthy();

    // Navigation away works at once, and back shows the failure again for a retry.
    await user.click(screen.getByRole('button', { name: 'Home' }));
    await waitFor(() => expect(screen.getByText('Home module')).toBeTruthy());
    await user.click(screen.getByRole('button', { name: 'Flaky' }));
    expect(await screen.findByRole('alert')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Flaky module loaded')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sibling counter 1' })).toBeTruthy();
    expect(attempts).toBe(2);
  });
});
