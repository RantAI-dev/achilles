// Shared by the W1-8 auth acceptance tests: a scripted /v1 server behind the real runtime.
import type { ApiConfig } from '../../api/config';
import { createAppRuntime } from '../../api/runtime';
import type { components } from '../../api/schema.gen';

export type MeResponse = components['schemas']['MeResponse'];

export const API_ONLY: ApiConfig = { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };

export const ME: MeResponse = {
  user: { id: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90', email: 'ada@lovelace.dev', displayName: 'Ada Lovelace' },
  organization: { id: '0193b2c4-0000-7000-8000-000000000001', name: 'Analytical Engines', role: 'owner' },
  capabilities: ['chat'],
  maxUploadBytes: 26_214_400,
  maxMultipartUploadBytes: 1_073_741_824,
  isStorageConfigured: true,
};

export function envelope(status: number, code: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify({ error: { code, message: 'm', requestId: 'r1', ...extra } }), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r1', ...headers },
  });
}

export type Route = (body: unknown) => Response | Promise<Response>;

/** A runtime whose fetch answers from `routes`, keyed "METHOD /path". Unknown routes are 404. */
export function scriptedRuntime(routes: Record<string, Route>, opts: { migrated?: string[] } = {}) {
  const calls: { key: string; body: unknown }[] = [];
  const fetch = async (input: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${input}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ key, body });
    const route = routes[key];
    return route ? route(body) : envelope(404, 'not_found');
  };
  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated: opts.migrated });
  return { runtime, calls, routes };
}

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
