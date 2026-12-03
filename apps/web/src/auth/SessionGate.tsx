import { useEffect, useRef, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AccessProvider } from '../api/AccessProvider';
import { isApiError } from '../api/errors';
import { RuntimeProvider } from '../api/RuntimeProvider';
import type { AppRuntime } from '../api/runtime';
import { AchillesShell } from '../components/layout/AchillesShell';
import { Button } from '../components/ui/button';
import type { WorkspaceDataSource } from '../data/dataSource';
import { AchillesProvider } from '../store/AchillesContext';
import { DirectorySyncBridge } from '../store/DirectorySyncBridge';
import { fetchMe } from './authApi';
import { loginPathFor } from './paths';
import { ME_QUERY_KEY } from './queryClient';
import { SessionProvider } from './SessionContext';

export interface SessionGateProps {
  runtime: AppRuntime;
  navigate?: (to: string) => void;
  location?: { pathname: string; search: string };
  children?: ReactNode;
}

const defaultNavigate = (to: string) => window.location.assign(to);

export function SessionGate({
  runtime,
  navigate = defaultNavigate,
  location = window.location,
  children = <AchillesShell />,
}: SessionGateProps) {
  const meQuery = useQuery({
    queryKey: ME_QUERY_KEY,
    queryFn: ({ signal }) => fetchMe(runtime.router.auth, signal),
    retry: false,
    initialData: runtime.initialMe ?? undefined,
    staleTime: runtime.initialMe ? Infinity : 0,
  });

  const isUnauthenticated =
    meQuery.isError &&
    isApiError(meQuery.error, 'unauthenticated') &&
    meQuery.error.status === 401;

  const redirectedRef = useRef(false);
  useEffect(() => {
    if (isUnauthenticated && !redirectedRef.current) {
      redirectedRef.current = true;
      navigate(loginPathFor(location));
    }
    if (!isUnauthenticated) {
      redirectedRef.current = false;
    }
  }, [isUnauthenticated, navigate, location]);

  const dataSourceRef = useRef<{
    runtime: AppRuntime;
    userId: string;
    source: WorkspaceDataSource;
  } | null>(null);

  // A failed background refetch keeps the cached session, so the shell and its state stay mounted.
  const me = isUnauthenticated ? null : (meQuery.data ?? null);
  if (me) {
    // Sync capabilities before children mount so router/ws and AccessProvider agree on the first render.
    runtime.setCapabilities(me.capabilities);
    if (
      !dataSourceRef.current ||
      dataSourceRef.current.runtime !== runtime ||
      dataSourceRef.current.userId !== me.user.id
    ) {
      dataSourceRef.current = {
        runtime,
        userId: me.user.id,
        source: runtime.createDataSource(me),
      };
    }
  } else {
    dataSourceRef.current = null;
  }

  if (meQuery.isPending) {
    return (
      <div className="min-h-screen w-full flex flex-col items-center justify-center bg-background text-muted-foreground select-none">
        <div role="status" aria-live="polite" className="flex flex-col items-center gap-3">
          <div className="h-5 w-5 rounded-full border-2 border-border border-t-foreground/75 animate-spin [animation-duration:650ms]" />
          <span className="text-xs font-medium tracking-tight text-muted-foreground">
            Checking your session…
          </span>
        </div>
      </div>
    );
  }

  if (isUnauthenticated) {
    return null;
  }

  if (!me || !dataSourceRef.current) {
    return (
      <div className="min-h-screen w-full flex flex-col items-center justify-center bg-background text-foreground px-4">
        <div className="w-full max-w-[360px] rounded-xl border border-border bg-card text-card-foreground shadow-sm p-6 text-center space-y-4">
          <p role="alert" className="text-sm font-medium text-foreground">
            Could not reach the server.
          </p>
          <Button
            type="button"
            variant="default"
            onClick={() => void meQuery.refetch()}
            disabled={meQuery.isFetching}
          >
            Retry
          </Button>
        </div>
      </div>
    );
  }

  return (
    <SessionProvider me={me} runtime={runtime} navigate={navigate}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={runtime.config} capabilities={me.capabilities}>
          <AchillesProvider dataSource={dataSourceRef.current.source}>
            <DirectorySyncBridge />
            {children}
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </SessionProvider>
  );
}
