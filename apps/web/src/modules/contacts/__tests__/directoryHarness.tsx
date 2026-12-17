import { createRef, useEffect } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { SessionGate } from '../../../auth/SessionGate';
import { ME, scriptedRuntime, type Route } from '../../../auth/__tests__/fakeServer';
import departmentFixtures from '../../../demo/fixtures/departments.json';
import groupFixtures from '../../../demo/fixtures/user-groups.json';
import userFixtures from '../../../demo/fixtures/users.json';
import { useAchilles } from '../../../store/AchillesContext';
import type { ContactsTab } from '../../../store/types';
import { PhoneTitleBar } from '../../../components/layout/phone/PhoneTitleBar';
import { CallsContext, idleCallsValue } from '../../calls/callsContext';
import { useContactsStore } from '../contactsStore';
import { ContactsModule } from '../ContactsModule';
import { ContactsSidebarSection } from '../ContactsSidebarSection';

// The API answers the same data the demo fixtures hold, so the org chart reads what it reads in demo mode.
const AT = '2026-11-11T08:30:00.000Z';

const DIRECTORY = userFixtures
  .filter((u) => u.orgRole !== 'guest')
  .map((u) => ({
    id: u.id,
    displayName: u.name,
    email: u.email,
    jobTitle: u.role,
    role: u.orgRole,
    teamIds: [],
    departmentId: u.departmentId || null,
    managerId: u.managerId ?? null,
    timeZone: u.timeZone ?? null,
    workingHours: u.workHours ?? null,
  }));

const DEPARTMENTS = departmentFixtures.map((d) => ({
  id: d.id,
  name: d.name,
  parentId: d.parentId,
  headId: d.headId,
  memberCount: DIRECTORY.filter((e) => e.departmentId === d.id).length,
  createdAt: AT,
  updatedAt: AT,
}));

const GROUPS = groupFixtures.map((g) => ({
  id: g.id,
  handle: g.handle,
  name: g.name,
  description: g.description,
  memberCount: g.memberIds.length,
  createdAt: AT,
  updatedAt: AT,
}));

/** API routes for departments, the directory and user groups, answered from the demo fixtures. */
export function directoryRoutes(): Record<string, Route> {
  const routes: Record<string, Route> = {
    'GET /v1/departments?limit=200': () => Response.json({ data: DEPARTMENTS, nextCursor: null }),
    'GET /v1/contacts/directory?limit=200': () => Response.json({ data: DIRECTORY, nextCursor: null }),
    'GET /v1/user-groups?limit=200': () => Response.json({ data: GROUPS, nextCursor: null }),
  };
  for (const group of groupFixtures) {
    routes[`GET /v1/user-groups/${group.id}/members?limit=200`] = () =>
      Response.json({
        data: DIRECTORY.filter((e) => group.memberIds.includes(e.id)),
        nextCursor: null,
      });
  }
  return routes;
}

function ContactsSetup({ tab, departmentId, chart }: { tab?: ContactsTab; departmentId: string | null; chart: boolean }) {
  const { setContactsTab } = useAchilles();
  useEffect(() => {
    if (tab) setContactsTab(tab);
  }, [tab, setContactsTab]);
  useEffect(() => {
    useContactsStore.setState({ selectedDepartmentId: departmentId, chartOpen: chart, profileId: null });
  }, [departmentId, chart]);
  return null;
}

/**
 * Mounts Contacts behind the session gate, as the app does: the API answers `/v1/auth/me` with the
 * given capabilities, so the directory, departments and groups queries run.
 */
export function mountDirectory(opts: {
  capabilities: string[];
  role?: 'owner' | 'member' | 'guest';
  tab?: ContactsTab;
  departmentId?: string | null;
  /** Opens the department chart instead of the people list. */
  chart?: boolean;
  routes?: Record<string, Route>;
  /** Renders the Contacts sidebar beside the module, as the app shell does. */
  sidebar?: boolean;
  /** Offers calls, as the app does when chat, meetings and calls answer from one door. */
  calls?: boolean;
  /** Renders the phone's floating top buttons, so the Search button at the top can be pressed. */
  titleBar?: boolean;
}) {
  const me = {
    ...ME,
    organization: { ...ME.organization, role: opts.role ?? 'owner' },
    capabilities: opts.capabilities,
  };
  const { runtime, calls } = scriptedRuntime(
    {
      'GET /v1/auth/me': () => Response.json(me),
      ...directoryRoutes(),
      'GET /v1/contacts/external?limit=200': () => Response.json({ data: [], nextCursor: null }),
      'GET /v1/teams?limit=200': () => Response.json({ data: [], nextCursor: null }),
      ...opts.routes,
    },
    { migrated: opts.capabilities }
  );
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/contacts', search: '' }}>
        <ContactsSetup tab={opts.tab} departmentId={opts.departmentId ?? null} chart={opts.chart ?? false} />
        <CallsContext.Provider value={{ ...idleCallsValue, available: !!opts.calls }}>
          {opts.titleBar && <PhoneTitleBar module="contacts" drawerOpen={false} onOpenDrawer={() => {}} openerRef={createRef()} />}
          {opts.sidebar && <ContactsSidebarSection />}
          <ContactsModule />
        </CallsContext.Provider>
      </SessionGate>
    </QueryClientProvider>
  );
  return { view, calls };
}

export const PRODUCT_DEPARTMENT_ID = 'd1db066f-da69-589d-a6f0-39ab7c42ec51';
/** The rows of the people list on screen. */
export function listedPeople(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="list"] > [role="listitem"]')).map(
    (row) => row.querySelector('button')?.textContent ?? ''
  );
}

/** A department card in the org chart, found by its name. */
export function chartNode(name: string): HTMLElement {
  const found = Array.from(document.querySelectorAll<HTMLElement>('li > button[aria-pressed]')).find((b) =>
    b.textContent?.includes(name)
  );
  if (!found) throw new Error(`no org chart node named ${name}`);
  return found;
}

export const ENGINEERING_DEPARTMENT_ID = '0a894cc9-7dc2-5f6d-bfee-fe4628bf882e';
