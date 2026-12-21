// The New Group Chat dialog must not move under the pointer: a fixed height keeps the footer still
// when members load or chips change, and a fixed minimum width keeps Cancel still when the Create
// label switches to "Creating…". happy-dom has no layout, so these tests pin the classes that give it.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { NewChannelDialog } from '../NewChannelDialog';
import { asPhone } from './asPhone';

type Req = { method: string; path: string; body?: unknown };

function makeRuntime(handler: (req: Req) => unknown): RuntimeHandle {
  const transport = {
    async request<T>(req: Req): Promise<T> {
      return handler(req) as T;
    },
  };
  return {
    router: {
      auth: transport as never,
      forFeature: () => transport as never,
      external: () => async () => new Response(null, { status: 200 }),
    },
    setActingUser() {},
    resetDemo() {},
  } as RuntimeHandle;
}

function mountDialog(handler: (req: Req) => unknown, props: { onOpenChange?: (open: boolean) => void; onBack?: () => void } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <RuntimeProvider runtime={makeRuntime(handler)}>
          <AccessProvider
            config={{ mode: 'api', hybrid: false }}
            capabilities={['chat', 'contacts']}
            migrated={['chat', 'contacts']}
          >
            <AchillesProvider dataSource={seedWorkspaceDataSource}>
              <NewChannelDialog open preselectedUserIds={[]} isGuest={false} onOpenChange={props.onOpenChange ?? (() => {})} onBack={props.onBack} />
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

const FIXED_HEIGHT = 'h-[min(82vh,640px)]';
const STABLE_WIDTH = 'min-w-[8.5rem]';

afterEach(() => {
  cleanup();
});

describe('NewChannelDialog layout stays still', () => {
  it('fixes the dialog height and the Create button width in the idle state', async () => {
    mountDialog(() => ({ data: [], nextCursor: null }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.className.split(/\s+/)).toContain(FIXED_HEIGHT);

    const create = screen.getByRole('button', { name: 'Create Group' });
    expect(create.className.split(/\s+/)).toContain(STABLE_WIDTH);
  });

  it('keeps the Create button at the same stable width in the pending state', async () => {
    const user = userEvent.setup();
    // A request that never settles keeps the mutation pending, so the label reads "Creating…".
    mountDialog((req) => (req.method === 'POST' ? new Promise(() => {}) : { data: [], nextCursor: null }));
    await user.type(await screen.findByLabelText('Group Name'), 'Quiet room');
    await user.click(screen.getByRole('button', { name: 'Create Group' }));

    const pending = await screen.findByRole('button', { name: 'Creating…' });
    expect(pending.className.split(/\s+/)).toContain(STABLE_WIDTH);
    expect((pending as HTMLButtonElement).disabled).toBe(true);
    expect((await screen.findByRole('dialog')).className.split(/\s+/)).toContain(FIXED_HEIGHT);
  });

  it('enables Create with a name and zero members, and sends an empty memberIds', async () => {
    const user = userEvent.setup();
    const bodies: unknown[] = [];
    mountDialog((req) => {
      if (req.method === 'POST' && req.path === '/v1/conversations') {
        bodies.push(req.body);
        return { id: 'new-1', name: 'Solo room' };
      }
      return { data: [], nextCursor: null };
    });
    await user.type(await screen.findByLabelText('Group Name'), 'Solo room');

    const create = screen.getByRole('button', { name: 'Create Group' }) as HTMLButtonElement;
    expect(create.disabled).toBe(false);
    expect(screen.getByText(/0 selected/)).toBeTruthy();

    await user.click(create);
    await waitFor(() => expect(bodies.length).toBe(1));
    expect(bodies[0]).toEqual(expect.objectContaining({ kind: 'channel', name: 'Solo room', memberIds: [] }));
  });
});

describe('NewChannelDialog submits once', () => {
  it('sends one create request when the form is submitted twice before the first settles', async () => {
    const user = userEvent.setup();
    let creates = 0;
    mountDialog((req) => {
      if (req.method === 'POST' && req.path === '/v1/conversations') {
        creates += 1;
        return new Promise(() => {});
      }
      return { data: [], nextCursor: null };
    });
    await user.type(await screen.findByLabelText('Group Name'), 'Design review: onboarding flow');
    const form = screen.getByRole('button', { name: 'Create Group' }).closest('form');
    if (!form) throw new Error('no form');
    // A double click or Enter plus a click lands both submits before React re-renders.
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await screen.findByRole('button', { name: 'Creating…' });
    expect(creates).toBe(1);
  });
});

describe('New group opened from New chat', () => {
  it('goes back to New chat from the phone header instead of closing', async () => {
    const restore = asPhone();
    try {
      const closes: boolean[] = [];
      let backs = 0;
      mountDialog(() => ({ data: [], nextCursor: null }), { onOpenChange: (o) => closes.push(o), onBack: () => (backs += 1) });
      expectAbsent(screen.queryByRole('button', { name: 'Cancel' }));
      // The phone header comes first; the desktop footer, hidden on a phone, says the same.
      fireEvent.click((await screen.findAllByRole('button', { name: 'Back' }))[0]);
      expect(backs).toBe(1);
      expect(closes).toEqual([]);
    } finally {
      restore();
    }
  });

  it('keeps Cancel when it was opened on its own', async () => {
    const restore = asPhone();
    try {
      mountDialog(() => ({ data: [], nextCursor: null }));
      expect((await screen.findAllByRole('button', { name: 'Cancel' })).length).toBeGreaterThan(0);
      expectAbsent(screen.queryByRole('button', { name: 'Back' }));
    } finally {
      restore();
    }
  });
});
