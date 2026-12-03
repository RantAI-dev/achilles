import { QueryClient } from '@tanstack/react-query';
import { registerStoreReset } from '../store/resetRegistry';

export const ME_QUERY_KEY = ['auth', 'me'] as const;

export const queryClient = new QueryClient();

registerStoreReset(() => {
  queryClient.removeQueries({
    predicate: (q) => !(q.queryKey[0] === 'auth' && q.queryKey[1] === 'me'),
  });
});
