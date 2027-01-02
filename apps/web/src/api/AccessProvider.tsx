import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { VALID_MODULES } from '../lib/routing';
import { routeFeature, type Access, type FeatureKey } from './access';
import { expandCapabilities } from './capabilities';
import type { ApiConfig } from './config';
import { MIGRATED_MODULES } from './migratedModules';
import { UNKNOWN_UPLOAD_LIMITS, type UploadLimits } from './uploadLimits';

function buildAccess(
  config: Pick<ApiConfig, 'mode' | 'hybrid'>,
  capabilities: readonly string[],
  migrated: readonly string[],
  uploadLimits: UploadLimits = UNKNOWN_UPLOAD_LIMITS
): Access {
  const expanded = expandCapabilities(capabilities);
  const ctx = { mode: config.mode, hybrid: config.hybrid, capabilities: expanded, migrated };
  const route = (key: FeatureKey) => routeFeature(key, ctx);
  const canAccess = (key: FeatureKey) => route(key) !== 'hidden';
  return {
    route,
    canAccess,
    demoDoor: config.mode === 'demo',
    uploadLimits,
    visibleModules: VALID_MODULES.filter((id) => canAccess(id)),
    canSwitchPersona: config.mode === 'demo',
    canResetDemo: config.mode === 'demo' || config.hybrid,
    canSignOut: config.mode === 'api',
  };
}

// Without a provider the shell behaves as the demo door, so a test can render one piece of it alone.
const DEMO_ACCESS = buildAccess({ mode: 'demo', hybrid: false }, [], []);

const AccessContext = createContext<Access>(DEMO_ACCESS);

export function AccessProvider({
  config,
  capabilities,
  migrated = MIGRATED_MODULES,
  uploadLimits = UNKNOWN_UPLOAD_LIMITS,
  children,
}: {
  config: Pick<ApiConfig, 'mode' | 'hybrid'>;
  capabilities: readonly string[];
  /** The web's migrated-module list; a prop only so tests can show a partly backed shell. */
  migrated?: readonly string[];
  /** The session's upload limits from `/me`; a prop only so tests can mount storage-off doors. */
  uploadLimits?: UploadLimits;
  children: ReactNode;
}) {
  const { mode, hybrid } = config;
  const value = useMemo(
    () => buildAccess({ mode, hybrid }, capabilities, migrated, uploadLimits),
    [mode, hybrid, capabilities, migrated, uploadLimits]
  );
  return <AccessContext.Provider value={value}>{children}</AccessContext.Provider>;
}

/** What the shell may show. The only way a component learns about the two doors. */
export function useAccess(): Access {
  return useContext(AccessContext);
}
