import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import type { CalendarSettingsResponse, HolidayResponse } from '../../../api/clients/calendar';
import { API_ONLY, envelope, scriptedRuntime, tick, type Route } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { AdminModule } from '../AdminModule';
import { CalendarSettingsCard } from '../CalendarSettingsCard';

const AT = '2026-11-11T08:30:00.000Z';

const DEFAULT_SETTINGS: CalendarSettingsResponse = {
  workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
  weekStartsOn: 'monday',
  defaultTimeZone: 'Asia/Jakarta',
  updatedAt: null,
};

function setup(opts: {
  canEdit?: boolean;
  settings?: CalendarSettingsResponse;
  holidays?: HolidayResponse[];
  extra?: Record<string, Route>;
} = {}) {
  let settings = opts.settings ?? { ...DEFAULT_SETTINGS, workingHours: { ...DEFAULT_SETTINGS.workingHours } };
  const holidays: HolidayResponse[] = [...(opts.holidays ?? [])];
  const capabilities = ['calendar.settings'];

  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/calendar/settings': () => Response.json(settings),
      'PATCH /v1/calendar/settings': (body) => {
        const patch = body as Partial<CalendarSettingsResponse>;
        settings = {
          ...settings,
          ...patch,
          workingHours: patch.workingHours ?? settings.workingHours,
          updatedAt: AT,
        };
        return Response.json(settings);
      },
      'GET /v1/calendar/holidays?&limit=200': () => Response.json({ data: holidays, nextCursor: null }),
      'POST /v1/calendar/holidays': (body) => {
        const b = body as { occursOn: string; name: string; kind: 'public' | 'company' };
        if (holidays.some((h) => h.occursOn === b.occursOn)) {
          return envelope(409, 'conflict');
        }
        const created: HolidayResponse = {
          id: `0193b2c4-0000-7000-8000-00000000020${holidays.length + 1}`,
          occursOn: b.occursOn,
          name: b.name,
          kind: b.kind,
          createdAt: AT,
          updatedAt: AT,
        };
        holidays.push(created);
        return Response.json(created, { status: 201 });
      },
      ...opts.extra,
    },
    { migrated: capabilities }
  );
  runtime.setCapabilities(capabilities);

  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={capabilities} migrated={capabilities}>
          <TooltipProvider>
            <CalendarSettingsCard organizationName="Analytical Engines" canEdit={opts.canEdit ?? true} />
          </TooltipProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );

  return { calls, holidays, unmount: view.unmount };
}

afterEach(async () => {
  await tick(10);
});

describe('CalendarSettingsCard', () => {
  it('shows settings from GET /v1/calendar/settings and sends only changed keys in one PATCH', async () => {
    const user = userEvent.setup();
    const { calls } = setup();

    const startInput = (await screen.findByLabelText('Work start')) as HTMLInputElement;
    const endInput = screen.getByLabelText('Work end') as HTMLInputElement;
    expect(startInput.value).toBe('09:00');
    expect(endInput.value).toBe('18:00');
    expect(screen.getByRole('button', { name: 'Mon' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Sat' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('combobox', { name: 'Week starts on' }).textContent).toContain('Monday');
    expect(screen.getByRole('button', { name: 'Default time zone' }).textContent).toContain('Jakarta');

    // Change only weekStartsOn and save.
    await user.click(screen.getByRole('combobox', { name: 'Week starts on' }));
    await user.click(await screen.findByRole('option', { name: 'Sunday' }));
    await user.click(screen.getByRole('button', { name: 'Save settings' }));

    const patchCall = calls.find((c) => c.key === 'PATCH /v1/calendar/settings');
    expect(patchCall).toBeTruthy();
    expect(patchCall?.body).toEqual({ weekStartsOn: 'sunday' });
  });

  it('shows 400 invalid_request fieldErrors next to their inputs on save', async () => {
    const user = userEvent.setup();
    setup({
      extra: {
        'PATCH /v1/calendar/settings': () =>
          envelope(400, 'invalid_request', {
            errors: [{ field: '/workingHours/end', message: 'End must be after start.' }],
          }),
      },
    });

    const endInput = await screen.findByLabelText('Work end');
    await user.clear(endInput);
    await user.type(endInput, '08:00');
    await user.tab();
    await user.click(screen.getByRole('button', { name: 'Save settings' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('End must be after start.');
    expect(endInput.getAttribute('aria-invalid')).toBe('true');
  });

  it('lists holidays by date, adds, edits, deletes, and shows 409 message on taken date', async () => {
    const user = userEvent.setup();
    const initial: HolidayResponse[] = [
      { id: 'hol-2', occursOn: '2026-12-25', name: 'Christmas Day', kind: 'public', createdAt: AT, updatedAt: AT },
      { id: 'hol-1', occursOn: '2026-12-01', name: 'Company Retreat', kind: 'company', createdAt: AT, updatedAt: AT },
    ];

    const { calls, holidays } = setup({
      holidays: initial,
      extra: {
        'PATCH /v1/calendar/holidays/hol-1': (body) => {
          const b = body as Partial<HolidayResponse>;
          const idx = holidays.findIndex((h) => h.id === 'hol-1');
          holidays[idx] = { ...holidays[idx], ...b, updatedAt: AT };
          return Response.json(holidays[idx]);
        },
        'DELETE /v1/calendar/holidays/hol-1': () => {
          const idx = holidays.findIndex((h) => h.id === 'hol-1');
          if (idx >= 0) holidays.splice(idx, 1);
          return new Response(null, { status: 204 });
        },
      },
    });

    expect(await screen.findByText('Company Retreat')).toBeTruthy();
    expect(screen.getByText('Christmas Day')).toBeTruthy();

    // Add a holiday using the DatePicker.
    await user.click(screen.getByRole('button', { name: 'Holiday date' }));
    const grid = await screen.findByRole('grid');
    const day15 = within(grid).getByRole('button', { name: /15/ });
    await user.click(day15);
    await user.type(screen.getByLabelText('Name'), 'Founders Day');
    await user.click(screen.getByRole('button', { name: 'Add Holiday' }));

    expect(await screen.findByText('Founders Day')).toBeTruthy();
    const postCall = calls.find((c) => c.key === 'POST /v1/calendar/holidays');
    expect((postCall?.body as { name: string; kind: string }).name).toBe('Founders Day');

    // Trigger 409 conflict on the same date.
    await user.click(screen.getByRole('button', { name: 'Holiday date' }));
    const grid2 = await screen.findByRole('grid');
    await user.click(within(grid2).getByRole('button', { name: /15/ }));
    await user.type(screen.getByLabelText('Name'), 'Duplicate Day');
    await user.click(screen.getByRole('button', { name: 'Add Holiday' }));

    const conflictAlert = await screen.findByRole('alert');
    expect(conflictAlert.textContent).toBe('There is already a holiday on that day.');

    // Rename an existing holiday.
    await user.click(screen.getByRole('button', { name: 'Edit Company Retreat' }));
    const editName = screen.getByLabelText('Edit holiday name');
    await user.clear(editName);
    await user.type(editName, 'Annual Retreat');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Annual Retreat')).toBeTruthy();
    expect(calls.find((c) => c.key === 'PATCH /v1/calendar/holidays/hol-1')?.body).toEqual({ name: 'Annual Retreat' });

    // Delete the holiday.
    await user.click(screen.getByRole('button', { name: 'Remove Annual Retreat' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'DELETE /v1/calendar/holidays/hol-1')).toBe(true));
  }, 15000); // userEvent.type renders once per key; the three forms took over 5 s at load 30.

  it('renders read-only for members and hides the section when calendar.settings is disabled', async () => {
    const view = setup({
      canEdit: false,
      holidays: [{ id: 'hol-1', occursOn: '2026-12-25', name: 'Christmas Day', kind: 'public', createdAt: AT, updatedAt: AT }],
    });

    expect(await screen.findByText('Read only')).toBeTruthy();
    expect((await screen.findByLabelText('Work start') as HTMLInputElement).disabled).toBe(true);
    expectAbsent(screen.queryByRole('button', { name: 'Save settings' }));
    expectAbsent(screen.queryByRole('button', { name: 'Add Holiday' }));
    expectAbsent(screen.queryByRole('button', { name: 'Remove Christmas Day' }));
    view.unmount();

    // When calendar.settings is absent, AdminModule hides both settings and rooms.
    const features = ['admin', 'admin.teams', 'contacts'];
    const { runtime } = scriptedRuntime(
      {
        'GET /v1/contacts/directory?limit=200': () => Response.json({ data: [], nextCursor: null }),
        'GET /v1/teams?limit=200': () => Response.json({ data: [], nextCursor: null }),
      },
      { migrated: features }
    );
    runtime.setCapabilities(features);

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
            <AchillesProvider dataSource={seedWorkspaceDataSource}>
              <TooltipProvider>
                <AdminModule />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    expect(await screen.findByRole('heading', { name: 'Teams & Spaces' })).toBeTruthy();
    expectAbsent(screen.queryByRole('heading', { name: /Calendar, Working Hours/ }));
    expectAbsent(screen.queryByRole('heading', { name: 'Meeting Rooms' }));
  });
});
