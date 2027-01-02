import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useMemo, useState } from 'react';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { CURRENT_USER_ID, SEED_PROJECTS } from '../../../../data/seedData';
import type { WorkDestination, DeliverySurfaceProps } from '../../workSurface';
import type { WorkContext, WorkTeams } from '../../workTeams/contract';
import { initialDeliveryForNewProject } from '../defaults';
import { useDeliveryStore, personaKeyFor } from '../store';
import { buildTemplatePlan } from '../templates';
import { PortfolioSurface } from '../ui/PortfolioSurface';
import { WorkloadSurface } from '../ui/WorkloadSurface';
import { ProjectSurface } from '../ui/ProjectSurface';

type Store = ReturnType<typeof useAchilles>;
let store: Store;

const Probe = () => {
  store = useAchilles();
  return null;
};

const products: WorkContext[] = [
  { key: 'product:ach', name: 'Achilles', canManage: true, archived: false },
  { key: 'product:token', name: 'TokenHub', canManage: true, archived: false },
];

function makeTeams(
  linkMap: Record<string, string[]>,
  setLinkMap: React.Dispatch<React.SetStateAction<Record<string, string[]>>>,
  projects: Store["projects"],
  updateCalls?: Array<[string, string[]]>
): WorkTeams {
  return {
    enabled: true,
    contexts: products,
    links: [],
    contributors: [],
    myTeams: [],
    pinnedIds: [],
    focus: null,
    page: null,
    setFocus: () => {},
    navigate: () => {},
    togglePin: () => {},
    work: () => [],
    involved: () => [],
    saveLink: () => null,
    removeLink: () => null,
    savePerson: () => null,
    removePerson: () => null,
    assign: () => null,
    createProduct: () => null,
    productProjects: (key) => linkMap[key] ?? [],
    updateProductProjects: (key, ids) => {
      if (ids.some((id) => !projects.some((p) => p.id === id))) return "Project not yet visible";
      updateCalls?.push([key, [...ids]]);
      setLinkMap((previous) => ({ ...previous, [key]: [...new Set(ids)] }));
      return null;
    },
    membershipConflict: () => false,
  };
}

const SurfaceHost: React.FC<{
  surface: 'portfolio' | 'project' | 'workload';
  projectId?: string;
  open: (destination: WorkDestination) => void;
  productCalls?: Array<[string, string[]]>;
  links?: Record<string, string[]>;
}> = ({ surface, projectId, open, productCalls, links }) => {
  const s = useAchilles();
  const [linkMap, setLinkMap] = useState<Record<string, string[]>>(links ?? {});
  const teams = useMemo(() => makeTeams(linkMap, setLinkMap, s.projects, productCalls), [linkMap, s.projects, productCalls]);
  const props: DeliverySurfaceProps = {
    teams,
    items: s.tasks,
    projects: s.projects,
    open,
    inContext: () => true,
    projectId,
  };
  return surface === 'portfolio' ? (
    <PortfolioSurface {...props} />
  ) : surface === 'workload' ? (
    <WorkloadSurface {...props} />
  ) : (
    <ProjectSurface {...props} onClassic={() => {}} />
  );
};

const mount = (ui: React.ReactNode) =>
  render(
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <TooltipProvider>
        <Probe />
        {ui}
      </TooltipProvider>
    </AchillesProvider>
  );

beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  }
});

afterEach(() => {
  act(() => resetAllStores());
});

const ready = async () => {
  await waitFor(() => expect(store.tasks.length).toBeGreaterThan(0), { timeout: 4000 });
};

/** Opens the row's menu, runs `check` on its items, and closes it again. */
const inRowMenu = async (title: string, check: (names: string[], item: (name: string) => HTMLElement) => void) => {
  const row = (await screen.findByText(title)).closest('[role="row"]') as HTMLElement;
  const user = userEvent.setup();
  await user.click(within(row).getByRole('button', { name: /^Actions for/ }));
  const menu = await screen.findByRole('menu');
  check(
    within(menu).getAllByRole('menuitem').map((item) => item.textContent ?? ''),
    (name) => within(menu).getByRole('menuitem', { name }),
  );
  if (screen.queryByRole('menu')) await user.keyboard('{Escape}');
  await waitFor(() => expectAbsent(screen.queryByRole('menu')));
};

const clickRowAction = (title: string, action: string) =>
  inRowMenu(title, (_names, item) => {
    fireEvent.click(item(action));
  });

describe('delivery surfaces', () => {
  it('renders portfolio health and progress and opens projects', async () => {
    const open = mock();
    mount(<SurfaceHost surface="portfolio" open={open} />);
    await ready();
    expect(await screen.findByRole('heading', { name: 'Portfolio' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /At risk/ })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: /Q4 Launch/ }));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'project', tab: 'overview' }));
  });

  it('switches portfolio views, groups the table by product and filters by product', async () => {
    mount(<SurfaceHost surface="portfolio" open={mock()} />);
    await ready();
    await screen.findByText('Q4 Launch');
    fireEvent.click(screen.getByRole('tab', { name: 'Gallery' }));
    expect(await screen.findByRole('button', { name: 'Q4 Launch, At risk' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Table' }));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^Group by: / }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Product' }));
    // No project is linked to a product in this host yet, so every project sits under "No product".
    expect(await screen.findByRole('button', { name: /^No product/ })).toBeTruthy();
  });

  it('lists every product by product, opens its page and filters the rows to it', async () => {
    const q4 = SEED_PROJECTS.find((p) => p.name === 'Q4 Launch')!;
    const other = SEED_PROJECTS.find((p) => p.id !== q4.id && p.status !== 'archived')!;
    const open = mock();
    mount(<SurfaceHost surface="portfolio" open={open} links={{ 'product:ach': [q4.id] }} />);
    await ready();
    await screen.findByText(other.name);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^Group by: / }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Product' }));
    // TokenHub has no projects and still has its section, with a way to its own page.
    expect(await screen.findByRole('button', { name: /^TokenHub/ })).toBeTruthy();
    expect(screen.getByText('No projects in this product yet.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Open TokenHub' }));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'product', id: 'token' }));

    await user.click(screen.getByRole('button', { name: /^Product: / }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Achilles' }));
    const table = screen.getByRole('table');
    await waitFor(() => expect(table.textContent?.includes(other.name)).toBe(false));
    expect(table.textContent).toContain('Q4 Launch');
  });

  it('ignores a saved product that is gone', async () => {
    localStorage.setItem(`achilles.portfolio.view.${CURRENT_USER_ID}`, JSON.stringify({ layout: 'table', group: 'health', product: 'product:gone', archived: false }));
    mount(<SurfaceHost surface="portfolio" open={mock()} />);
    await ready();
    expect(await screen.findByText('Q4 Launch')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Product: All products' })).toBeTruthy();
    localStorage.removeItem(`achilles.portfolio.view.${CURRENT_USER_ID}`);
  });

  it('shows the workload by person and day', async () => {
    mount(<SurfaceHost surface="workload" open={mock()} />);
    await ready();
    expect(await screen.findByRole('heading', { name: 'Workload' })).toBeTruthy();
    const table = await screen.findByRole('table', { name: 'Workload' });
    expect(within(table).getAllByRole('columnheader').length).toBe(9);
    expect(screen.getByText('No date or PIC')).toBeTruthy();
    // Today's date uses the calendar's own badge, which is readable in both themes.
    expect(table.querySelector('[role="columnheader"] [class*="--cal-today"]') !== null).toBe(true);
    // An opened person's work sits in a row of its own, so every child of a row group is a row.
    fireEvent.click(within(within(table).getAllByRole('rowheader')[0]).getByRole('button'));
    const list = await waitFor(() => table.querySelector('[role="rowgroup"] ul')!);
    expect(list.parentElement?.getAttribute('role')).toBe('cell');
    expect(list.parentElement?.parentElement?.getAttribute('role')).toBe('row');
  });

  it('creates a campaign project with two product links and real template work', async () => {
    const open = mock();
    const productCalls: Array<[string, string[]]> = [];
    mount(<SurfaceHost surface="portfolio" open={open} productCalls={productCalls} />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'New project' }));
    fireEvent.change(await screen.findByLabelText('Project name'), {
      target: { value: 'Partner Webinar' },
    });
    fireEvent.change(screen.getByLabelText('Start from'), { target: { value: 'campaign' } });
    fireEvent.click(screen.getByLabelText('Achilles'));
    fireEvent.click(screen.getByLabelText('TokenHub'));
    expect(Boolean(screen.queryByLabelText('Approved budget'))).toBe(false);
    expectAbsent(screen.queryByLabelText('Currency'));

    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));

    await waitFor(() => {
      expect(store.projects.some((project) => project.name === 'Partner Webinar')).toBe(true);
    });
    const project = store.projects.find((candidate) => candidate.name === 'Partner Webinar')!;
    expect(productCalls.map(([key]) => key).sort()).toEqual(['product:ach', 'product:token']);
    for (const [, ids] of productCalls) expect(ids).toContain(project.id);
    await waitFor(
      () => {
        expect(store.tasks.filter((task) => task.projectId === project.id)).toHaveLength(6);
      },
      { timeout: 4000 }
    );
    const tasks = store.tasks.filter((task) => task.projectId === project.id);
    expect(tasks.map((task) => task.title).sort()).toEqual([
      'Approve campaign budget',
      'Approve invitation copy',
      'Campaign production',
      'Design campaign artwork',
      'Prepare campaign brief',
      'Publish campaign invitation',
    ]);
    expect(new Set(tasks.map((task) => task.key)).size).toBe(6);
    const persona = personaKeyFor(store.organization.id, store.currentUser.id);
    const saved = useDeliveryStore.getState().personas[persona]?.[project.id];
    expect(saved).toBeTruthy();
    expect(Object.keys(saved?.approvals ?? {})).toHaveLength(2);
    const publish = tasks.find((task) => task.title === 'Publish campaign invitation')!;
    expect(saved?.dependencies[publish.id]).toHaveLength(3);
    expect(saved?.budget.budget).toBe(0);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ kind: 'project', id: project.id }));
  });

  it(
    'drives campaign approvals, guarded publication, handover and outcome',
    async () => {
    const open = mock();
    const Host: React.FC = () => {
      const s = useAchilles();
      const [linkMap, setLinkMap] = useState<Record<string, string[]>>({});
      const teams = useMemo(() => makeTeams(linkMap, setLinkMap, s.projects), [linkMap, s.projects]);
      const [projectId, setProjectId] = useState<string | null>(null);
      const create = () => {
        const project = s.createProject({ name: 'Campaign Test', key: 'CMP' });
        if (!project) return;
        const persona = personaKeyFor(s.organization.id, s.currentUser.id);
        useDeliveryStore.getState().setDelivery(
          persona,
          project.id,
          initialDeliveryForNewProject({
            projectId: project.id,
            leadId: s.currentUser.id,
            targetDate: '2026-12-15',
            template: 'campaign',
            today: '2026-12-01',
          })
        );
        useDeliveryStore
          .getState()
          .enqueueTemplate(persona, project.id, buildTemplatePlan('campaign', '2026-12-15', project.id));
        setProjectId(project.id);
      };
      if (!projectId) {
        return (
          <button type="button" onClick={create}>
            Create test campaign
          </button>
        );
      }
      return (
        <ProjectSurface
          teams={teams}
          items={s.tasks}
          projects={s.projects}
          open={open}
          inContext={() => true}
          projectId={projectId}
        />
      );
    };
    mount(<Host />);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Create test campaign' }));
    await waitFor(
      () => {
        const created = store.projects.find((project) => project.name === 'Campaign Test');
        expect(created).toBeTruthy();
        expect(store.tasks.filter((task) => task.projectId === created?.id)).toHaveLength(6);
      },
      { timeout: 4000 }
    );
    const project = store.projects.find((candidate) => candidate.name === 'Campaign Test')!;
    fireEvent.click(screen.getByRole('tab', { name: 'Work' }));

    // Publication is blocked until artwork and both parallel approvals are complete.
    await inRowMenu('Publish campaign invitation', (_names, item) => {
      expect(item('Confirm publication').getAttribute('aria-disabled')).toBe('true');
    });

    // Approve the two parallel approvals.
    for (const title of ['Approve campaign budget', 'Approve invitation copy']) {
      await clickRowAction(title, 'Approve');
      await inRowMenu(title, (names) => expect(names).not.toContain('Approve'));
    }

    for (const title of ['Prepare campaign brief', 'Design campaign artwork']) {
      await clickRowAction(title, 'Start');
      await clickRowAction(title, 'Submit for review');
      await clickRowAction(title, 'Complete');
      await inRowMenu(title, (names) => expect(names).not.toContain('Complete'));
    }

    await inRowMenu('Publish campaign invitation', (_names, item) => {
      expect(item('Confirm publication').getAttribute('aria-disabled')).not.toBe('true');
      fireEvent.click(item('Confirm publication'));
    });
    await waitFor(() => {
      expect(store.tasks.find((task) => task.title === 'Publish campaign invitation')?.status).toBe('done');
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Controls' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review handover' }));
    fireEvent.change(await screen.findByLabelText('Package summary'), {
      target: { value: 'Invitation campaign delivered' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Submit handover' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Accept handover' }));
    await waitFor(() => {
      expect(screen.getByText('Project accepted')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Results' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Record result' }));
    fireEvent.change(await screen.findByLabelText('Actual'), { target: { value: '17' } });
    fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'Base' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save result' }));
    await waitFor(() => {
      expect(screen.getByText('Target missed')).toBeTruthy();
      expect(screen.getAllByText('Accepted').length).toBeGreaterThan(0);
    });

    // Accepted project is read-only on Work.
    fireEvent.click(screen.getByRole('tab', { name: 'Work' }));
    expect(await screen.findByText(/Accepted projects are read-only/)).toBeTruthy();
    expect(project.id).toBeTruthy();
  },
    20000
  );
});
