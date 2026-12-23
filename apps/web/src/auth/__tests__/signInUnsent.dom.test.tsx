// A signed-in person finds nobody else's unsent document text in the tab.
import '@testing-library/react';
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ApiConfig } from '../../api/config';
import { createAppRuntime } from '../../api/runtime';
import { createDemoRuntime } from '../../demo';
import { createUnsentTextStore } from '../../lib/docSync/unsentText';
import { SessionProvider } from '../SessionContext';

const API: ApiConfig = { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };
const DEMO: ApiConfig = { ...API, mode: 'demo' };

afterEach(() => sessionStorage.clear());

function leftBehind(userId: string) {
  createUnsentTextStore(sessionStorage, 'earlier-page').save({
    userId,
    assetId: 'asset-1',
    title: 'Weekly plan',
    blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'Book the room' }] }],
    savedAt: 1,
  });
}

const owners = () =>
  ['ada', 'grace'].filter((userId) => createUnsentTextStore(sessionStorage).list(userId).length > 0);

/** Signs `userId` in, and says whose text the first thing inside the session could still read. */
function signIn(userId: string, runtime = createAppRuntime(API, null)) {
  const seen: string[][] = [];
  function Inside() {
    seen.push(owners());
    return null;
  }
  const me = { capabilities: [], organization: { id: 'org-1' }, user: { id: userId } } as unknown as Parameters<
    typeof SessionProvider
  >[0]['me'];
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SessionProvider me={me} runtime={runtime} navigate={() => {}}>
        <Inside />
      </SessionProvider>
    </QueryClientProvider>,
  );
  return seen[0];
}

describe('signing in', () => {
  it('keeps the text of the same person', () => {
    leftBehind('ada');
    expect(signIn('ada')).toEqual(['ada']);
    expect(owners()).toEqual(['ada']);
  });

  it('deletes the text of another person before anything inside can open a document', () => {
    leftBehind('ada');
    leftBehind('grace');
    expect(owners()).toEqual(['ada', 'grace']);
    expect(signIn('grace')).toEqual(['grace']);
    expect(owners()).toEqual(['grace']);
  });

  it('keeps the text of every persona on the demo door, which has no sign-in', () => {
    leftBehind('ada');
    leftBehind('grace');
    expect(signIn('ada', createAppRuntime(DEMO, createDemoRuntime()))).toEqual(['ada', 'grace']);
  });
});
