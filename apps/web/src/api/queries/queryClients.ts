import { QueryClient, QueryClientContext } from '@tanstack/react-query';
import { useContext } from 'react';
import { registerStoreReset } from '../../store/resetRegistry';

/**
 * The fallback QueryClient for views mounted without a QueryClientProvider (DOM tests of one
 * module alone). Resetting the stores (persona switch, demo reset) drops every query under
 * `keyPrefix`, so one persona's cached rows cannot leak into the next persona's view.
 */
export function createFallbackQueryClient(keyPrefix: string): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  registerStoreReset(() => {
    client.removeQueries({ predicate: (q) => q.queryKey[0] === keyPrefix });
  });
  return client;
}

/** The provider's QueryClient, or the feature's fallback client when there is no provider. */
export function useFeatureQueryClient(fallbackClient: QueryClient): QueryClient {
  return useContext(QueryClientContext) ?? fallbackClient;
}
