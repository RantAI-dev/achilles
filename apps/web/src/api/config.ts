// How the web app reaches its data, read once from the VITE_* variables (docs/cutover.md,
// "Environment"). Only the transport layer reads this; UI components use useAccess().

export type ApiMode = 'demo' | 'api';

export interface ApiConfig {
  mode: ApiMode;
  /** True only in api mode with VITE_HYBRID_DEMO=true: unbacked modules stay on the demo transport. */
  hybrid: boolean;
  /** No trailing slash. Empty means the page's own origin. */
  apiBaseUrl: string;
  /** No trailing slash. Never empty. */
  wsBaseUrl: string;
}

export interface PageLocation {
  protocol: string;
  host: string;
}

function clean(value: string | undefined): string {
  return (value ?? '').trim().replace(/\/+$/, '');
}

export function readApiMode(raw: string | undefined): ApiMode {
  const value = (raw ?? '').trim();
  if (value === '' || value === 'demo') return 'demo';
  if (value === 'api') return 'api';
  throw new Error(`VITE_API_MODE must be "demo", "api" or unset; got "${value}".`);
}

/** `VITE_HYBRID_DEMO`: unset, empty or `false` is false, `true` is true, anything else is an error. */
export function readHybridFlag(raw: string | undefined): boolean {
  const value = (raw ?? '').trim();
  if (value === '' || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error(`VITE_HYBRID_DEMO must be "true", "false" or unset; got "${value}".`);
}

export function readApiConfig(
  env: Record<string, string | undefined>,
  location: PageLocation
): ApiConfig {
  const mode = readApiMode(env.VITE_API_MODE);
  const hybrid = readHybridFlag(env.VITE_HYBRID_DEMO) && mode === 'api';
  const apiBaseUrl = clean(env.VITE_API_BASE_URL);
  const explicitWs = clean(env.VITE_WS_BASE_URL);
  let wsBaseUrl: string;
  if (explicitWs) {
    wsBaseUrl = explicitWs;
  } else if (apiBaseUrl) {
    wsBaseUrl = apiBaseUrl.replace(/^http(s?):/i, (_m, s: string) => `ws${s}:`);
  } else {
    wsBaseUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
  }
  return { mode, hybrid, apiBaseUrl, wsBaseUrl };
}
