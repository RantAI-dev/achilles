import { describe, expect, it, mock } from 'bun:test';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import type { TaskItem, TaskProject } from '../../../../types/achilles';
import type { WorkTeams } from '../../workTeams/contract';
import { ProductSurface, ItemProductLinks, useProductMembership } from '../index';
import { useProductWorkStore } from '../store';
import { SEED_USERS } from '../../../../data/seedData';

const makeTeams = (projects: TaskProject[]): WorkTeams => {
  const projectId = (key: string) => projects.find((project) => project.key === key)?.id ?? '';
  return {
    enabled: true,
    contexts: [
      { key: 'product:ach', name: 'Achilles', canManage: true, archived: false },
      { key: 'product:token', name: 'TokenHub', canManage: true, archived: false },
      { key: `project:${projectId('Q4L')}`, name: 'Q4 Launch', canManage: true, archived: false },
    ],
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
    productProjects: (key) =>
      key === 'product:ach'
        ? [projectId('Q4L'), projectId('ENT')].filter(Boolean)
        : key === 'product:token'
          ? [projectId('ENT')].filter(Boolean)
          : [],
    updateProductProjects: () => null,
    membershipConflict: () => false,
  };
};

function SurfaceHarness({
  tab,
  onOpen,
}: {
  tab?: string;
  onOpen: ReturnType<typeof mock>;
}) {
  const { tasks, projects } = useAchilles();
  return (
    <ProductSurface
      productId="ach"
      tab={tab}
      teams={makeTeams(projects)}
      items={tasks}
      projects={projects}
      open={onOpen}
      inContext={() => false}
    />
  );
}

let activeItem: TaskItem | null = null;

function MembershipProbe({ teams, item }: { teams: WorkTeams; item: TaskItem }) {
  const member = useProductMembership(teams);
  return <span data-testid="member">{String(member(item, 'product:ach'))}</span>;
}

function ItemHarness() {
  const { tasks, projects } = useAchilles();
  const teams = makeTeams(projects);
  const probeTeams = { ...teams, productProjects: () => [] };
  const q4 = projects.find((project) => project.key === 'Q4L');
  const item = tasks.find(
    (task) => task.projectId === q4?.id && task.issueType !== 'epic'
  ) as TaskItem;
  activeItem = item;
  const open = mock(() => {});
  return (
    <div>
      <ItemProductLinks
        teams={teams}
        items={tasks}
        projects={projects}
        open={open}
        inContext={() => false}
        item={item}
      />
      <MembershipProbe teams={probeTeams} item={item} />
    </div>
  );
}

const mount = (node: React.ReactNode) => {
  window.history.replaceState(null, '', '/tasks');
  return render(
    <AchillesProvider dataSource={seedWorkspaceDataSource}>{node}</AchillesProvider>
  );
};

describe('ProductSurface', () => {
  it('renders header, navigation and working tabs from real visible work', () => {
    const open = mock(() => {});
    mount(<SurfaceHarness tab="catalog" onOpen={open} />);
    expect(screen.getByRole('heading', { name: 'Achilles' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Feature catalog/ })).toBeTruthy();
    expect(screen.getByText('Task management')).toBeTruthy();

    fireEvent.click(screen.getByText('Task management'));
    expect(screen.getByRole('heading', { name: 'Task management' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Decisions' }));
    expect(screen.getByText('Task management specification')).toBeTruthy();
    expect(screen.getByText('Keep type when changing parent')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Work' }));
    expect(screen.getByText(/linked item\(s\)/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Projects' }));
    expect(screen.getByText(/Q4 Launch/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Discovery' }));
    expect(screen.getByRole('heading', { name: /Opportunities/ })).toBeTruthy();
    expect(screen.getByText('Launch readiness visibility')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Releases' }));
    expect(screen.getByText('No releases planned')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Insights' }));
    expect(screen.getByText('No results recorded yet')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Open dashboard in Base/ }));
    expect(open).toHaveBeenCalledWith({ kind: 'dashboard', context: 'product:ach' });

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByText('Product settings')).toBeTruthy();
    expect(screen.getByText('Productivity')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Calendar' }));
    expect(open).toHaveBeenCalledWith({ kind: 'calendar', context: 'product:ach' });
  });

  it('shows a safe missing state for an inaccessible product', () => {
    const open = mock(() => {});
    mount(
      <ProductSurface
        productId="missing"
        teams={makeTeams([])}
        items={[]}
        projects={[]}
        open={open}
        inContext={() => false}
      />
    );
    expect(screen.getByText('Product not available')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open Portfolio' }));
    expect(open).toHaveBeenCalledWith({ kind: 'portfolio' });
  });
});

describe('ItemProductLinks', () => {
  it('shows attribution from shared links and opens the editor', () => {
    mount(<ItemHarness />);
    expect(screen.getByText('Product context')).toBeTruthy();
    expect(screen.getByText(/Achilles/)).toBeTruthy();
    expect(screen.getByText('Feature · Task management')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Edit links' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('Direct product links')).toBeTruthy();
    expect(screen.getByText('Features')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByTestId('member').textContent).toBe('true');
    act(() => {
      useProductWorkStore
        .getState()
        .setItemLinks(SEED_USERS[0].id, ['product:ach', 'product:token'], activeItem!.id, [], []);
    });
    expect(screen.getByTestId('member').textContent).toBe('false');
    act(() => {
      useProductWorkStore
        .getState()
        .setItemLinks(SEED_USERS[0].id, ['product:ach', 'product:token'], activeItem!.id, ['product:ach'], []);
    });
    expect(screen.getByTestId('member').textContent).toBe('true');
  });
});
