import { expect, test } from 'bun:test';
import { act, render } from '@testing-library/react';
import { AccessProvider } from '../../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../../store/AchillesContext';
import type { WorkTeams } from '../contract';
import { useWorkTeams } from '../useWorkTeams';

function mount(server = false) {
  const views: WorkTeams[] = [];
  let app: ReturnType<typeof useAchilles>;
  function Consumer({ index }: { index: number }) {
    app = useAchilles();
    views[index] = useWorkTeams();
    return null;
  }
  render(
    <AccessProvider config={{ mode: server ? 'api' : 'demo', hybrid: false }} capabilities={['contacts']}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <Consumer index={0} />
        <Consumer index={1} />
      </AchillesProvider>
    </AccessProvider>
  );
  return { views, shell: () => app };
}

test('two consumers share updates, follow project focus and discard stale actions after reset', () => {
  const { views, shell } = mount();
  const id = shell().teams[0].id;
  act(() => views[0].togglePin(id));
  expect(views[1].pinnedIds).toEqual([id]);
  const project = views[0].contexts.find((c) => !c.archived)!;
  act(() => views[0].setFocus(project.key));
  expect(views[1].focus).toBe(project.key);
  act(() => { views[1].createProduct('Independent', []); });
  const product = views[0].contexts.find((c) => c.key.startsWith('product:'))!;
  act(() => views[0].setFocus(product.key));
  expect(shell().activeProjectScope).toBeNull();
  expect(views[1].focus).toBe(product.key);
  act(() => shell().setActiveProjectScope(project.key.slice(8)));
  expect(views[1].focus).toBe(project.key);
  act(() => shell().setActiveProjectScope(null));
  expect(views[0].focus).toBeNull();
  const stale = views[0];
  act(() => shell().resetDemoData());
  expect(views[0].pinnedIds).toEqual([]);
  expect(views[1].contexts.some((c) => c.key === product.key)).toBe(false);
  expect(stale.createProduct('Stale', [])).toBeNull();
  act(() => views[1].togglePin(id));
  const next = shell().users.find((u) => u.id !== shell().currentUser.id && u.orgRole !== 'guest')!;
  act(() => shell().switchCurrentUser(next.id));
  expect(views[0].pinnedIds).toEqual([]);
});

test('server-only shell has no Work demo state or actions', () => {
  const { views } = mount(true);
  expect(views[0].enabled).toBe(false);
  expect(views[0].links).toEqual([]);
  expect(views[0].createProduct('Denied', [])).toBeNull();
});
