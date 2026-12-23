// A reload can leave resume records in a tab whose Drive is not opened again. Nothing of the
// Drive is imported here: sign-out itself has to bring what forgets them.
import '@testing-library/react';
import { describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { AppRuntime } from '../../api/runtime';
import { useSession, type Session } from '../SessionContext';
import { SessionProvider } from '../SessionProvider';

const ME = {
  capabilities: [],
  organization: { id: 'org-1', name: 'Achilles', slug: 'achilles', role: 'member' },
  user: { id: 'ada', displayName: 'Ada Lovelace', email: 'ada@lovelace.dev' },
} as unknown as Parameters<typeof SessionProvider>[0]['me'];

describe('signing out before the Drive opens', () => {
  it('forgets the resume records an earlier page left', async () => {
    const record = 'achilles:drive-upload:ada:org-1:blob-1';
    sessionStorage.setItem(record, '{}');
    const runtime = { router: { auth: { request: async () => undefined } } } as unknown as AppRuntime;
    let signOut!: Session['signOut'];
    function Probe() {
      signOut = useSession().signOut;
      return null;
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider me={ME} runtime={runtime} navigate={() => {}}>
          <Probe />
        </SessionProvider>
      </QueryClientProvider>
    );
    await signOut();
    expect(sessionStorage.getItem(record)).toBeNull();
  });
});
