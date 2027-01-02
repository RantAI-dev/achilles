import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AchillesLoader } from '../components/ui/AchillesLoader';
import { AccessProvider } from '../api/AccessProvider';
import { uploadLimitsFromMe } from '../api/uploadLimits';
import { isApiError } from '../api/errors';
import { RuntimeProvider } from '../api/RuntimeProvider';
import type { AppRuntime } from '../api/runtime';
import { AchillesShell } from '../components/layout/AchillesShell';
import { Button } from '../components/ui/button';
import type { WorkspaceDataSource } from '../data/dataSource';
import { AchillesProvider } from '../store/AchillesContext';
import { DirectorySyncBridge } from '../store/DirectorySyncBridge';
import { fetchMe } from './authApi';
import { clearLegacyEditorText } from './clearLegacyEditorText';
import { loginPathFor } from './paths';
import { ME_QUERY_KEY } from './queryClient';
import { SessionProvider } from './SessionProvider';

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
      // A session that had ended before the page loaded runs no store reset.
      clearLegacyEditorText();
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
  const uploadLimits = useMemo(() => uploadLimitsFromMe(me), [me]);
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
      <AchillesLoader label="Checking your session…" className="min-h-screen w-full bg-background" />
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
        <AccessProvider
          config={runtime.config}
          capabilities={me.capabilities}
          uploadLimits={uploadLimits}
        >
          <AchillesProvider dataSource={dataSourceRef.current.source}>
            <DirectorySyncBridge />
            {children}
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </SessionProvider>
  );
}
