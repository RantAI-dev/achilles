import { expectAbsent } from '../../../../../test/expectAbsent';
import { describe, expect, it } from 'bun:test';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  DIRECTORY_1,
  OWNER_ID,
  PROJECT_1,
  PROJECT_2,
  PROJECT_Q4,
  PROJECT_WEB,
  TASK_ID,
  fail,
  makeDetail,
  makeSummary,
  mountCopilot,
  mountWithHeaders,
  ok,
  routesFor,
} from './harness';

async function openCopilot(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Work Copilot' }));
  return screen.findByLabelText('Ask Work Copilot');
}

async function ask(user: ReturnType<typeof userEvent.setup>, prompt: string) {
  const input = screen.getByLabelText('Ask Work Copilot') as HTMLInputElement;
  await user.clear(input);
  await user.type(input, prompt);
  await user.click(screen.getByRole('button', { name: 'Send command' }));
}

function writeCalls(calls: { key: string }[]) {
  return calls.filter((call) => !call.key.startsWith('GET '));
}

describe('API Work Copilot writes', () => {
  it('previews an editable task draft, creates once, invalidates work and navigates', async () => {
    const user = userEvent.setup();
    const posts: unknown[] = [];
    const routes = routesFor({
      items: [makeSummary()],
      extra: {
        'POST /v1/work-items': (body) => {
          posts.push(body);
          const input = body as { title: string; projectId: string; assigneeId: string; dueOn: string };
          return ok(
            makeDetail({
              id: 'new-task',
              key: 'WRK-9',
              title: input.title,
              projectId: input.projectId,
              assigneeId: input.assigneeId,
              dueOn: input.dueOn,
            }),
            201,
          );
        },
      },
    });
    const mounted = mountCopilot(routes);
    mounted.queryClient.setQueryData(['work', 'probe'], 'alive');
    await openCopilot(user);
    expect(screen.getByRole('button', { name: 'Create task Review launch copy' })).toBeTruthy();

    await ask(user, 'Buat task Cek materi promo');
    const title = (await screen.findByLabelText('Draft title')) as HTMLInputElement;
    expect(title.value).toBe('Cek materi promo');
    expect((screen.getByLabelText('Draft project') as HTMLSelectElement).value).toBe('');
    expect((screen.getByLabelText('Draft assignee') as HTMLSelectElement).value).toBe(OWNER_ID);
    expect(screen.getByText(/Personal work/)).toBeTruthy();

    fireEvent.change(title, { target: { value: 'Cek materi promo final' } });
    fireEvent.change(screen.getByLabelText('Draft project'), {
      target: { value: PROJECT_Q4 },
    });
    fireEvent.change(screen.getByLabelText('Draft due date'), {
      target: { value: '2026-12-24' },
    });
    expect(writeCalls(mounted.calls)).toEqual([]);

    await user.click(screen.getByRole('button', { name: 'Confirm & create' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({
      title: 'Cek materi promo final',
      typeKey: 'task',
      projectId: PROJECT_Q4,
      parentId: null,
      teamId: null,
      assigneeId: OWNER_ID,
      priority: 'medium',
      startOn: null,
      dueOn: '2026-12-24',
      publishOn: null,
      productIds: [],
      featureIds: [],
    });
    expect(await screen.findByText(/Created WRK-9/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open work' }).getAttribute('href')).toBe(
      '/tasks?item=new-task',
    );
    await waitFor(() => expect(window.location.search).toBe('?item=new-task'));
    expect(mounted.queryClient.getQueryState(['work', 'probe'])?.isInvalidated).toBe(true);
    expect(posts).toHaveLength(1);
  });

  it('keeps explicit No project over active project scope and cancels without writing', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/tasks?project=project-q4');
    const posts: unknown[] = [];
    const routes = routesFor({
      extra: {
        'POST /v1/work-items': (body) => {
          posts.push(body);
          return ok(makeDetail({ id: 'new-task', key: 'WRK-9', title: 'Cek materi promo' }), 201);
        },
      },
    });
    const mounted = mountCopilot(routes);
    await openCopilot(user);

    await ask(user, 'Buat task Cek harga');
    const firstProject = (await screen.findByLabelText('Draft project')) as HTMLSelectElement;
    expect(firstProject.value).toBe(PROJECT_Q4);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Canceled')).toBeTruthy();
    expectAbsent(screen.queryByLabelText('Draft project'));
    expect(posts).toHaveLength(0);

    await ask(user, 'Buat task Cek materi promo tanpa project');
    const title = (await screen.findByLabelText('Draft title')) as HTMLInputElement;
    expect(title.value).toBe('Cek materi promo');
    expect((screen.getByLabelText('Draft project') as HTMLSelectElement).value).toBe('');
    expect(screen.getByText(/Personal work/)).toBeTruthy();
    expect(
      mounted.calls.some((call) => call.key === `GET /v1/projects/${PROJECT_Q4}`),
    ).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Confirm & create' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(Object.prototype.hasOwnProperty.call(posts[0], 'projectId')).toBe(true);
    expect((posts[0] as { projectId: unknown }).projectId).toBeNull();
  });

  it('refuses a stale version at confirm without writing and invalidates work', async () => {
    const user = userEvent.setup();
    let detailReads = 0;
    const routes = routesFor({
      items: [makeSummary()],
      extra: {
        [`GET /v1/work-items/${TASK_ID}`]: () => {
          detailReads += 1;
          return ok(makeDetail({ version: detailReads === 1 ? 1 : 2 }));
        },
        [`PATCH /v1/work-items/${TASK_ID}`]: () => {
          throw new Error('PATCH must not run for a stale preview');
        },
      },
    });
    const mounted = mountCopilot(routes);
    mounted.queryClient.setQueryData(['work', 'probe'], 'alive');
    await openCopilot(user);

    await ask(user, 'Assign WRK-2 to Ada Owner');
    expect((await screen.findByLabelText('Draft assignee') as HTMLSelectElement).value).toBe(
      OWNER_ID,
    );
    expect(screen.getByText(/Version:/)).toBeTruthy();
    expect(writeCalls(mounted.calls)).toEqual([]);

    await user.click(screen.getByRole('button', { name: 'Confirm assign' }));
    expect(await screen.findByText(/changed since the preview/i)).toBeTruthy();
    expect(detailReads).toBe(2);
    expect(writeCalls(mounted.calls)).toEqual([]);
    expect(screen.getByText('Draft stale')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Confirm assign' }));
    expect(mounted.queryClient.getQueryState(['work', 'probe'])?.isInvalidated).toBe(true);
  });

  it('refuses hidden work at preview and revoked work at confirm without leaking details', async () => {
    const user = userEvent.setup();
    const hiddenRoutes = routesFor({
      items: [makeSummary()],
      extra: { [`GET /v1/work-items/${TASK_ID}`]: () => fail(404, 'not_found') },
    });
    const hidden = mountCopilot(hiddenRoutes);
    await openCopilot(user);
    await ask(user, 'Selesaikan Review onboarding copy');
    expect(await screen.findByText(/work item is unavailable/i)).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Confirm complete' }));
    expect(writeCalls(hidden.calls)).toEqual([]);
    hidden.view.unmount();

    let reads = 0;
    const revokedRoutes = routesFor({
      items: [makeSummary()],
      extra: {
        [`GET /v1/work-items/${TASK_ID}`]: () => {
          reads += 1;
          return reads === 1 ? ok(makeDetail()) : fail(404, 'not_found');
        },
        [`POST /v1/work-items/${TASK_ID}/transition`]: () =>
          ok(makeDetail({ category: 'done', version: 2 })),
      },
    });
    const revoked = mountCopilot(revokedRoutes);
    await openCopilot(user);
    await ask(user, 'Complete WRK-2');
    await screen.findByRole('button', { name: 'Confirm complete' });
    await user.click(screen.getByRole('button', { name: 'Confirm complete' }));
    expect(await screen.findByText(/no longer available/i)).toBeTruthy();
    expect(screen.getByText('Refused')).toBeTruthy();
    expect(reads).toBe(2);
    expect(writeCalls(revoked.calls)).toEqual([]);
  });

  it('rechecks permissions before confirm and refuses a revoked edit right', async () => {
    const user = userEvent.setup();
    let reads = 0;
    const routes = routesFor({
      items: [makeSummary()],
      extra: {
        [`GET /v1/work-items/${TASK_ID}`]: () => {
          reads += 1;
          const base = makeDetail();
          return ok(
            reads === 1
              ? base
              : { ...base, capabilities: { ...base.capabilities, canEdit: false } },
          );
        },
        [`PATCH /v1/work-items/${TASK_ID}`]: () => {
          throw new Error('PATCH must not run without permission');
        },
      },
    });
    const mounted = mountCopilot(routes);
    await openCopilot(user);
    await ask(user, 'Assign WRK-2 to Ada Owner');
    await screen.findByRole('button', { name: 'Confirm assign' });
    await user.click(screen.getByRole('button', { name: 'Confirm assign' }));
    expect(await screen.findByText(/cannot change this work item/i)).toBeTruthy();
    expect(screen.getByText('Refused')).toBeTruthy();
    expect(reads).toBe(2);
    expect(writeCalls(mounted.calls)).toEqual([]);
  });

  it('denies guest writes and read-only item edits before any preview', async () => {
    const user = userEvent.setup();
    const guestRoutes = routesFor({
      items: [makeSummary()],
      directory: DIRECTORY_1,
      extra: { [`GET /v1/work-items/${TASK_ID}`]: () => ok(makeDetail()) },
    });
    const guest = mountCopilot(guestRoutes, { role: 'guest' });
    await openCopilot(user);
    await ask(user, 'Buat task X');
    expect(await screen.findByText(/Guests cannot create work/i)).toBeTruthy();
    await ask(user, 'Pindahkan WRK-2 ke Website');
    expect(await screen.findByText(/Guests cannot move work/i)).toBeTruthy();
    await ask(user, 'Assign WRK-2 to Ada Owner');
    expect(await screen.findByText(/Guests cannot reassign work/i)).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /Confirm/ }));
    expect(writeCalls(guest.calls)).toEqual([]);
    guest.view.unmount();

    const readOnlyRoutes = routesFor({
      items: [makeSummary()],
      extra: {
        [`GET /v1/work-items/${TASK_ID}`]: () =>
          ok({
            ...makeDetail(),
            capabilities: { ...makeDetail().capabilities, canEdit: false },
          }),
      },
    });
    const readOnly = mountCopilot(readOnlyRoutes, { role: 'member' });
    await openCopilot(user);
    await ask(user, 'Assign WRK-2 to Ada Owner');
    expect(await screen.findByText(/cannot change this work item/i)).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Confirm assign' }));
    expect(writeCalls(readOnly.calls)).toEqual([]);
  });

  it('retries a transient failure with the same body and idempotency key', async () => {
    const user = userEvent.setup();
    let postAttempts = 0;
    const routes = routesFor({
      extra: {
        'POST /v1/work-items': (body) => {
          postAttempts += 1;
          if (postAttempts === 1) return fail(503, 'unavailable');
          return ok(
            makeDetail({
              id: 'new-task',
              key: 'WRK-9',
              title: (body as { title: string }).title,
            }),
            201,
          );
        },
      },
    });
    const mounted = mountWithHeaders(routes);
    await openCopilot(user);
    await ask(user, 'Create task Retry me');
    await screen.findByRole('button', { name: 'Confirm & create' });
    await user.click(screen.getByRole('button', { name: 'Confirm & create' }));
    expect(await screen.findByText(/Couldn't confirm the change/i)).toBeTruthy();
    expectAbsent(screen.queryByText(/Created WRK-9/));
    expect(screen.getByRole('button', { name: 'Confirm & create' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Confirm & create' }));
    expect(await screen.findByText(/Created WRK-9/)).toBeTruthy();
    const posts = mounted.calls.filter((call) => call.key === 'POST /v1/work-items');
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body).toEqual(posts[1]!.body);
    expect(posts[0]!.headers['idempotency-key']).toBeTruthy();
    expect(posts[0]!.headers['idempotency-key']).toBe(posts[1]!.headers['idempotency-key']);
    expect(window.location.search).toBe('?item=new-task');
  });

  it('ignores double confirm clicks while a request is in flight', async () => {
    const user = userEvent.setup();
    let resolvePost!: (value: Response) => void;
    let postCount = 0;
    const routes = routesFor({
      extra: {
        'POST /v1/work-items': () => {
          postCount += 1;
          return new Promise<Response>((resolve) => {
            resolvePost = resolve;
          });
        },
      },
    });
    const mounted = mountWithHeaders(routes);
    await openCopilot(user);
    await ask(user, 'Create task Slow one');
    const confirm = (await screen.findByRole('button', {
      name: 'Confirm & create',
    })) as HTMLButtonElement;
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(postCount).toBe(1));
    expect(screen.getByRole('button', { name: 'Applying…' })).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Applying…' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    resolvePost(
      ok(makeDetail({ id: 'slow-task', key: 'WRK-10', title: 'Slow one' }), 201),
    );
    expect(await screen.findByText(/Created WRK-10/)).toBeTruthy();
    expect(postCount).toBe(1);
    expect(writeCalls(mounted.calls)).toHaveLength(1);
  });

  it('assigns, moves and completes with an explicit destination and version', async () => {
    const user = userEvent.setup();
    const assignCalls: { body: unknown; headers: Record<string, string> }[] = [];
    const assignMounted = mountWithHeaders(
      routesFor({
        items: [makeSummary()],
        directory: DIRECTORY_1,
        extra: {
          [`GET /v1/work-items/${TASK_ID}`]: () => ok(makeDetail()),
          [`PATCH /v1/work-items/${TASK_ID}`]: (body) => {
            assignCalls.push({
              body,
              headers: {},
            });
            return ok(makeDetail({ assigneeId: OWNER_ID, version: 2 }));
          },
        },
      }),
    );
    await openCopilot(user);
    await ask(user, 'Assign WRK-2 to Ada Owner');
    expect((await screen.findByLabelText('Draft assignee') as HTMLSelectElement).value).toBe(
      OWNER_ID,
    );
    expect(writeCalls(assignMounted.calls)).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Confirm assign' }));
    expect(await screen.findByText(/Assigned WRK-2/)).toBeTruthy();
    const patch = assignMounted.calls.find(
      (call) => call.key === `PATCH /v1/work-items/${TASK_ID}`,
    );
    expect(patch?.body).toEqual({ expectedVersion: 1, changes: { assigneeId: OWNER_ID } });
    expect(patch?.headers['idempotency-key']).toBeTruthy();
    expect(assignCalls).toHaveLength(1);
    assignMounted.view.unmount();

    const moveMounted = mountCopilot(
      routesFor({
        items: [makeSummary({ projectId: PROJECT_Q4 })],
        extra: {
          [`GET /v1/work-items/${TASK_ID}`]: () => ok(makeDetail({ projectId: PROJECT_Q4 })),
          [`POST /v1/work-items/${TASK_ID}/move`]: (body) => {
            expect(body).toEqual({ expectedVersion: 1, projectId: PROJECT_WEB, teamId: null });
            return ok(makeDetail({ projectId: PROJECT_WEB, version: 2 }));
          },
        },
      }),
    );
    await openCopilot(user);
    await ask(user, 'Pindahkan WRK-2 ke Website');
    expect(
      (await screen.findByLabelText('Destination project') as HTMLSelectElement).value,
    ).toBe(PROJECT_WEB);
    expect(writeCalls(moveMounted.calls)).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Confirm move' }));
    expect(await screen.findByText(/Moved WRK-2 to Website/)).toBeTruthy();
    expect(writeCalls(moveMounted.calls).map((call) => call.key)).toEqual([
      `POST /v1/work-items/${TASK_ID}/move`,
    ]);
    moveMounted.view.unmount();

    const completeMounted = mountCopilot(
      routesFor({
        items: [makeSummary()],
        extra: {
          [`GET /v1/work-items/${TASK_ID}`]: () => ok(makeDetail()),
          [`POST /v1/work-items/${TASK_ID}/transition`]: (body) => {
            expect(body).toEqual({ expectedVersion: 1, category: 'done', reason: null });
            return ok(makeDetail({ category: 'done', version: 2 }));
          },
        },
      }),
    );
    await openCopilot(user);
    await ask(user, 'Selesaikan WRK-2');
    expect((await screen.findByText(/Status:/)).parentElement?.textContent).toContain('Done');
    expect(writeCalls(completeMounted.calls)).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Confirm complete' }));
    expect(await screen.findByText(/Completed WRK-2/)).toBeTruthy();
    expect(writeCalls(completeMounted.calls).map((call) => call.key)).toEqual([
      `POST /v1/work-items/${TASK_ID}/transition`,
    ]);
  });

  it('clarifies missing or ambiguous details and refuses scheduled, email, approval and destructive commands', async () => {
    const user = userEvent.setup();
    const projects = [PROJECT_1, { ...PROJECT_2, name: 'Q4 Website' }];
    const routes = routesFor({
      projects,
      items: [makeSummary()],
      directory: DIRECTORY_1,
      extra: { [`GET /v1/work-items/${TASK_ID}`]: () => ok(makeDetail()) },
    });
    const mounted = mountCopilot(routes);
    await openCopilot(user);

    await ask(user, 'Buat task');
    expect(await screen.findByText(/Add a title for the task/i)).toBeTruthy();
    await ask(user, 'Buat task Cek harga di proyek Q4');
    expect(await screen.findByText(/Which project did you mean/i)).toBeTruthy();
    await ask(user, 'Assign WRK-2 to Jordan');
    expect(await screen.findByText(/Which assignee did you mean/i)).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /Confirm/ }));

    await ask(user, 'Setiap Jumat buat task laporan');
    expect(await screen.findByText(/Recurring or scheduled instructions aren't supported/i)).toBeTruthy();
    await ask(user, 'Jalankan Jumat nanti');
    expect(await screen.findAllByText(/Recurring or scheduled instructions aren't supported/i)).toHaveLength(2);
    await ask(user, 'Kirim email status');
    expect(await screen.findByText(/Sending email or messages/i)).toBeTruthy();
    await ask(user, 'Setujui permintaan');
    expect(await screen.findByText(/can't approve requests or confirm releases/i)).toBeTruthy();
    await ask(user, 'Hapus task WRK-2');
    expect(await screen.findByText(/Deleting or archiving work isn't available/i)).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /Confirm/ }));
    expect(writeCalls(mounted.calls)).toEqual([]);
  });

  it('refuses deleting or changing another item through a stale preview without server write', async () => {
    const user = userEvent.setup();
    const routes = routesFor({
      items: [makeSummary()],
      extra: {
        [`GET /v1/work-items/${TASK_ID}`]: () => ok(makeDetail()),
        [`POST /v1/work-items/${TASK_ID}/transition`]: () => {
          throw new Error('transition must not run');
        },
        [`POST /v1/work-items/${TASK_ID}/move`]: () => {
          throw new Error('move must not run');
        },
      },
    });
    const mounted = mountCopilot(routes);
    await openCopilot(user);
    await ask(user, 'Hapus task WRK-2');
    expect(await screen.findByText(/Deleting or archiving work isn't available/i)).toBeTruthy();
    await ask(user, 'Approve the request');
    expect(await screen.findByText(/can't approve requests/i)).toBeTruthy();
    expect(writeCalls(mounted.calls)).toEqual([]);
    expect(mounted.queryClient).toBeTruthy();
  });
});
