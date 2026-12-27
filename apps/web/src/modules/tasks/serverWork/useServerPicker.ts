import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAccess } from '../../../api/AccessProvider';
import { useFeatureTransport } from '../../../api/RuntimeProvider';
import { createWorkContextsClient } from '../../../api/clients/work/contexts';
import { useServerNavigation, useWorkQueryClient } from './navigation';
import { collectWorkPages } from './pages';

export function useServerPicker() {
  const nav = useServerNavigation();
  const enabled = useAccess().route('tasks') === 'api';
  const client = createWorkContextsClient(useFeatureTransport('tasks'));
  const cache = useWorkQueryClient();
  const products = useQuery({
    enabled,
    queryKey: ['work', nav.scope, 'picker', 'products'],
    queryFn: ({ signal }) => collectWorkPages(cursor => client.listProducts({ cursor }, signal), signal),
  }, cache);
  const projects = useQuery({
    enabled,
    queryKey: ['work', nav.scope, 'picker', 'projects'],
    queryFn: ({ signal }) => collectWorkPages(cursor => client.listProjects({ cursor }, signal), signal),
  }, cache);
  // A transient error is not an access decision. Only a fresh complete directory can clear focus.
  useEffect(() => {
    if (!enabled || !nav.focusKey) return;
    if (nav.productId && products.isSuccess && !products.isFetching &&
        !products.data.some(p => p.id === nav.productId && !p.isArchived)) nav.setFocus(null);
    if (nav.projectId && projects.isSuccess && !projects.isFetching &&
        !projects.data.some(p => p.id === nav.projectId && p.state !== 'archived')) nav.setFocus(null);
  }, [enabled, nav, products.data, products.isSuccess, products.isFetching,
    projects.data, projects.isSuccess, projects.isFetching]);
  return {
    nav,
    enabled,
    loading: products.isLoading || projects.isLoading,
    failed: products.isError || projects.isError,
    retry() {
      void products.refetch();
      void projects.refetch();
    },
    productRecords: products.data ?? [],
    projectRecords: projects.isError ? [] : projects.data ?? [],
    products: (products.isError ? [] : products.data ?? []).filter(row => !row.isArchived).map(row => ({
      kind: 'product' as const, id: row.id, name: row.name, key: '', private: row.visibility === 'private',
    })),
    projects: (projects.isError ? [] : projects.data ?? []).filter(row => row.state !== 'archived').map(row => ({
      kind: 'project' as const, id: row.id, name: row.name, key: row.key,
      color: row.color, private: row.visibility === 'private',
    })),
  };
}
