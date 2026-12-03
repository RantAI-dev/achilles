import type { QueryClient } from '@tanstack/react-query';
import { resetAllStores } from '../store/resetRegistry';
import { loginPathFor } from './paths';
import { ME_QUERY_KEY, queryClient as defaultQueryClient } from './queryClient';

export function createUnauthorizedHandler(deps?: {
  queryClient?: QueryClient;
  navigate?: (to: string) => void;
  getLocation?: () => { pathname: string; search: string };
}): () => void {
  const client = deps?.queryClient ?? defaultQueryClient;
  const navigate = deps?.navigate ?? ((to: string) => window.location.assign(to));
  const getLocation = deps?.getLocation ?? (() => window.location);

  return () => {
    resetAllStores();
    client.removeQueries({ queryKey: ME_QUERY_KEY });
    navigate(loginPathFor(getLocation()));
  };
}
