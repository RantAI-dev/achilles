import { useCallback, useRef, useState } from 'react';
import { isApiError } from '../../../api/errors';
import { randomUuid } from '../../../lib/randomUuid';
import { useWorkQueryClient } from '../../tasks/serverWork/navigation';
import { isRetryableActionError, requestErrorMessage } from './errors';

export interface ActionRunOptions<T> {
  /** Canonical payload signature. The same signature reuses the POST key on retry. */
  signature: string;
  execute: (idempotencyKey: string) => Promise<T>;
  onSuccess?: (result: T) => void;
  fallback?: string;
}

export function useRequestAction() {
  const queryClient = useWorkQueryClient();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const attemptRef = useRef<{ signature: string; key: string } | null>(null);

  const clearError = useCallback(() => setError(null), []);

  const run = useCallback(async <T,>(options: ActionRunOptions<T>): Promise<T | null> => {
    if (pendingRef.current) return null;
    if (!attemptRef.current || attemptRef.current.signature !== options.signature) {
      attemptRef.current = { signature: options.signature, key: randomUuid() };
    }
    const idempotencyKey = attemptRef.current.key;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    try {
      const result = await options.execute(idempotencyKey);
      attemptRef.current = null;
      void queryClient.invalidateQueries({ queryKey: ['work'] });
      options.onSuccess?.(result);
      return result;
    } catch (err) {
      if (!isRetryableActionError(err)) {
        attemptRef.current = null;
        if (
          isApiError(err) &&
          (err.status === 403 || err.status === 404 || err.status === 409 ||
            err.code === 'permission_denied' || err.code === 'not_found' || err.code === 'conflict')
        ) {
          void queryClient.invalidateQueries({ queryKey: ['work'] });
        }
      }
      setError(requestErrorMessage(err, options.fallback ?? 'Something went wrong. Try again.'));
      return null;
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }, [queryClient]);

  return { pending, error, clearError, run };
}
