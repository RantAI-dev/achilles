import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React, { useMemo, useState } from 'react';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import type { WorkDestination, DeliverySurfaceProps } from '../../workSurface';
import type { WorkContext, WorkTeams } from '../../workTeams/contract';
import { initialDeliveryForNewProject } from '../defaults';
import { useDeliveryStore, personaKeyFor } from '../store';
import { buildTemplatePlan } from '../templates';
import { PortfolioSurface } from '../ui/PortfolioSurface';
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
  surface: 'portfolio' | 'project';
  projectId?: string;
  open: (destination: WorkDestination) => void;
  productCalls?: Array<[string, string[]]>;
}> = ({ surface, projectId, open, productCalls }) => {
  const s = useAchilles();
  const [linkMap, setLinkMap] = useState<Record<string, string[]>>({});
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

const clickRowAction = async (title: string, action: string) => {
  const titleNode = await screen.findByText(title);
  const row = titleNode.closest('[role="listitem"]') as HTMLElement;
  fireEvent.click(within(row).getByRole('button', { name: action }));
};

describe('delivery surfaces', () => {
  it('renders portfolio health, progress, workload and opens projects', async () => {
    const open = mock();
    mount(<SurfaceHost surface="portfolio" open={open} />);
    await ready();
    expect(await screen.findByRole('heading', { name: 'Portfolio' })).toBeTruthy();
    expect(await screen.findByText('Q4 Launch')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Q4 Launch/ }));
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'project', tab: 'overview' })
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Workload' }));
    expect(await screen.findByText('Due in the next seven days')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Objectives' }));
    expect(await screen.findByText(/Achilles/)).toBeTruthy();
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
    const publishNode = await screen.findByText('Publish campaign invitation');
    const publishRow = publishNode.closest('[role="listitem"]') as HTMLElement;
    expect(
      (within(publishRow).getByRole('button', { name: 'Confirm publication' }) as HTMLButtonElement)
        .disabled
    ).toBe(true);

    const taskRow = async (title: string) =>
      (await screen.findByText(title)).closest('[role="listitem"]') as HTMLElement;

    // Approve the two parallel approvals.
    for (const title of ['Approve campaign budget', 'Approve invitation copy']) {
      const row = await taskRow(title);
      fireEvent.click(within(row).getByRole('button', { name: 'Approve' }));
      await waitFor(() => {
        expectAbsent(within(row).queryByRole('button', { name: 'Approve' }));
      });
    }

    for (const title of ['Prepare campaign brief', 'Design campaign artwork']) {
      await clickRowAction(title, 'Start');
      await waitFor(() => {
        const row = screen.getByText(title).closest('[role="listitem"]') as HTMLElement;
        expect(within(row).getByRole('button', { name: 'Submit for review' })).toBeTruthy();
      });
      await clickRowAction(title, 'Submit for review');
      await waitFor(() => {
        const row = screen.getByText(title).closest('[role="listitem"]') as HTMLElement;
        expect(within(row).getByRole('button', { name: 'Complete' })).toBeTruthy();
      });
      await clickRowAction(title, 'Complete');
      await waitFor(() => {
        const row = screen.getByText(title).closest('[role="listitem"]') as HTMLElement;
        expectAbsent(within(row).queryByRole('button', { name: 'Complete' }));
      });
    }

    const publishRowReady = await taskRow('Publish campaign invitation');
    const publishButton = within(publishRowReady).getByRole('button', { name: 'Confirm publication' }) as HTMLButtonElement;
    expect(publishButton.disabled).toBe(false);
    fireEvent.click(publishButton);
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
