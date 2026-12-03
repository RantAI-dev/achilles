import type { DemoFetch, DemoFetchOptions } from '../api/demoRuntimeTypes';
import { ERROR_CODES, type ErrorCode } from '../api/error-codes.gen';
import type { components } from '../api/schema.gen';
import orgFixture from './fixtures/org.json';
import usersFixture from './fixtures/users.json';

export type { DemoFetch, DemoFetchOptions };

type MeResponse = components['schemas']['MeResponse'];
type OrgRole = components['schemas']['OrgRole'];
type FieldError = components['schemas']['FieldError'];
type FixtureUser = (typeof usersFixture)[number];

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

const ROUTE_METHODS: Record<string, readonly string[]> = {
  '/v1/auth/me': ['GET'],
  '/v1/auth/login': ['POST'],
  '/v1/auth/logout': ['POST'],
  '/v1/auth/invites/accept': ['POST'],
  '/v1/auth/password-resets/confirm': ['POST'],
};

function resolveRequestId(headersInit: HeadersInit | undefined): string {
  const candidate = new Headers(headersInit).get('X-Request-Id');
  if (candidate !== null && REQUEST_ID_RE.test(candidate)) {
    return candidate;
  }
  return crypto.randomUUID();
}

function escapeJsonPointer(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function jsonResponse(body: unknown, status: number, requestId: string, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'X-Request-Id': requestId,
      ...extraHeaders,
    },
  });
}

function errorResponse(
  code: ErrorCode,
  requestId: string,
  options?: { errors?: FieldError[]; allow?: readonly string[] }
): Response {
  const spec = ERROR_CODES[code];
  const headers: Record<string, string> = {};
  if (spec.status === 401) {
    headers['WWW-Authenticate'] = 'Bearer';
  }
  if (options?.allow) {
    headers.Allow = options.allow.join(', ');
  }
  const error: Record<string, unknown> = {
    code,
    message: spec.message,
    requestId,
  };
  if (code === 'invalid_request' && options?.errors && options.errors.length > 0) {
    error.errors = options.errors;
  }
  return jsonResponse({ error }, spec.status, requestId, headers);
}

/** Builds a `MeResponse` from a fixture user record and the demo organization fixture. */
export function buildDemoMe(user: FixtureUser): MeResponse {
  return {
    user: {
      id: user.id,
      email: user.email,
      displayName: user.name,
    },
    organization: {
      id: orgFixture.id,
      name: orgFixture.name,
      role: user.orgRole as OrgRole,
    },
    capabilities: [],
  };
}

export const DEFAULT_DEMO_USER: FixtureUser = usersFixture[0];

async function readJsonObject(
  body: RequestInit['body'] | undefined
): Promise<Record<string, unknown> | null> {
  if (body === undefined || body === null) return null;
  const text = typeof body === 'string' ? body : await new Response(body).text();
  if (text.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function validateLoginBody(obj: Record<string, unknown>): {
  errors: FieldError[];
  email?: string;
  password?: string;
} {
  const errors: FieldError[] = [];
  if (!('email' in obj)) {
    errors.push({ field: '/email', code: 'required', message: 'Email is required.' });
  } else if (typeof obj.email !== 'string') {
    errors.push({ field: '/email', code: 'invalid_type', message: 'Email must be a string.' });
  }

  if (!('password' in obj)) {
    errors.push({ field: '/password', code: 'required', message: 'Password is required.' });
  } else if (typeof obj.password !== 'string') {
    errors.push({ field: '/password', code: 'invalid_type', message: 'Password must be a string.' });
  }

  for (const key of Object.keys(obj)) {
    if (key !== 'email' && key !== 'password') {
      errors.push({
        field: `/${escapeJsonPointer(key)}`,
        code: 'unknown_field',
        message: `Unknown field "${key}".`,
      });
    }
  }

  if (errors.length > 0) {
    return { errors };
  }
  return { errors, email: obj.email as string, password: obj.password as string };
}

/**
 * In-process `/v1` fetch handler for demo mode and the contract suite. Keeps one mutable session
 * per instance, starting signed in as the default owner persona.
 */
export function createDemoFetch(options: DemoFetchOptions = {}): DemoFetch {
  // W1-8b contract: slice S1 honours `options` (capabilities, browserSession).
  void options;
  let currentUser: FixtureUser | null = DEFAULT_DEMO_USER;

  const demoFetch = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const requestId = resolveRequestId(init.headers);
    const pathname = path.startsWith('http') ? new URL(path).pathname : path.split(/[?#]/)[0];
    const method = (init.method ?? 'GET').toUpperCase();

    const allowed = ROUTE_METHODS[pathname];
    if (!allowed) {
      return errorResponse('not_found', requestId);
    }
    if (!allowed.includes(method)) {
      return errorResponse('method_not_allowed', requestId, { allow: allowed });
    }

    if (pathname === '/v1/auth/me') {
      if (!currentUser) {
        return errorResponse('unauthenticated', requestId);
      }
      return jsonResponse(buildDemoMe(currentUser), 200, requestId);
    }

    if (pathname === '/v1/auth/logout') {
      currentUser = null;
      return new Response(null, {
        status: 204,
        headers: { 'X-Request-Id': requestId },
      });
    }

    if (pathname === '/v1/auth/login') {
      const obj = await readJsonObject(init.body);
      if (!obj) {
        return errorResponse('invalid_request', requestId);
      }
      const validated = validateLoginBody(obj);
      if (validated.errors.length > 0) {
        return errorResponse('invalid_request', requestId, { errors: validated.errors });
      }
      const normalizedEmail = validated.email!.trim().toLowerCase();
      const matched =
        validated.password!.length > 0
          ? usersFixture.find((u) => u.email.trim().toLowerCase() === normalizedEmail)
          : undefined;
      if (!matched) {
        return errorResponse('unauthenticated', requestId);
      }
      currentUser = matched;
      return jsonResponse(buildDemoMe(matched), 200, requestId);
    }

    // /v1/auth/invites/accept and /v1/auth/password-resets/confirm always reject tokens in demo mode.
    return errorResponse('invalid_request', requestId, {
      errors: [
        {
          field: '/token',
          code: 'invalid_token',
          message: 'This link is not valid or has expired.',
        },
      ],
    });
  };

  demoFetch.reset = () => {
    currentUser = DEFAULT_DEMO_USER;
  };

  // Stub until S1 (W1-8b): a no-op, so views that call it keep working before the demo store lands.
  demoFetch.setActingUser = (userId: string) => {
    void userId;
  };

  return demoFetch;
}

export const contractFetch: DemoFetch = createDemoFetch({ capabilities: ['admin', 'contacts'], browserSession: false });

function notImplemented(name: string): () => Promise<never> {
  return () => Promise.reject(new Error(`contractFixtures.${name} is not implemented yet`));
}

/**
 * The contract harness's fixtures for the demo target (tests/contract/harness.ts `ContractFixtures`),
 * bound to the same store as `contractFetch`. W1-8b contract: slice S1 implements them.
 */
export const contractFixtures = {
  createOrg: notImplemented('createOrg') as (name?: string) => Promise<string>,
  createUser: notImplemented('createUser') as (opts?: {
    orgId?: string;
    role?: string;
    status?: string;
  }) => Promise<{ userId: string; orgId: string; email: string; password: string }>,
  setMembership: notImplemented('setMembership') as (
    orgId: string,
    userId: string,
    change: { deactivated?: boolean; managerId?: string | null }
  ) => Promise<void>,
  addMembership: notImplemented('addMembership') as (orgId: string, userId: string, role: string) => Promise<void>,
  setAuthToken: notImplemented('setAuthToken') as (
    userId: string,
    kind: 'invite' | 'password_reset',
    token: string
  ) => Promise<void>,
  addPendingOutgoingContact: notImplemented('addPendingOutgoingContact') as (
    orgId: string,
    userId: string,
    email: string
  ) => Promise<void>,
  auditActions: notImplemented('auditActions') as (orgId: string) => Promise<string[]>,
  contactRowCount: notImplemented('contactRowCount') as (userId: string) => Promise<number>,
};
