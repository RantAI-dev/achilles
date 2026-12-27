// Contract for W1-2 auth: login, the session cookie, /me, logout, the Origin guard, CORS, rate
// limits, invite acceptance and password reset. scripts/contract.sh starts the server with
// ACHILLES_WEB_ORIGIN=http://web.allowed.test, ACHILLES_CORS_ALLOWED_ORIGINS=http://cors.allowed.test
// and ACHILLES_TRUSTED_PROXIES=127.0.0.1/32,::1/128, and leaves ACHILLES_COOKIE_SECURE at its default.
// Written by the lead before the build; do not edit to make them pass.
import { expect, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import type { components } from "../../apps/web/src/api/schema.gen.ts";
import {
  CORS_ORIGIN,
  createInvite,
  createResetToken,
  createUser,
  EVIL_ORIGIN,
  exec,
  freshIp,
  PASSWORD,
  uniqueEmail,
  WEB_ORIGIN,
} from "./fixtures.ts";
import { type ContractTarget, describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";

type MeResponse = components["schemas"]["MeResponse"];

const COOKIE = "achilles_session";

interface Call {
  cookie?: string;
  origin?: string;
  ip?: string;
  body?: unknown;
}

function call(target: ContractTarget, method: string, path: string, opts: Call = {}): Promise<Response> {
  const headers: Record<string, string> = { "x-forwarded-for": opts.ip ?? freshIp() };
  if (opts.cookie !== undefined) headers.cookie = `${COOKIE}=${opts.cookie}`;
  if (opts.origin !== undefined) headers.origin = opts.origin;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  return target.fetch(path, { method, headers, body });
}

/** The achilles_session Set-Cookie line, split into its value and lowercased attributes. */
function sessionCookie(res: Response): { value: string; attrs: string[]; raw: string } {
  const raw = res.headers.getSetCookie().find((line) => line.startsWith(`${COOKIE}=`));
  if (!raw) throw new Error(`no ${COOKIE} Set-Cookie in ${JSON.stringify(res.headers.getSetCookie())}`);
  const [pair, ...attrs] = raw.split(";").map((part) => part.trim());
  return { value: pair.slice(COOKIE.length + 1), attrs: attrs.map((a) => a.toLowerCase()), raw };
}

function expectSessionCookie(res: Response): string {
  const { value, attrs, raw } = sessionCookie(res);
  expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(attrs).toContain("httponly");
  expect(attrs).toContain("samesite=lax");
  expect(attrs).toContain("path=/");
  expect(attrs).toContain("secure");
  expect(attrs.some((a) => a.startsWith("domain"))).toBe(false);
  const maxAge = attrs.find((a) => a.startsWith("max-age="));
  expect(maxAge, raw).toBeDefined();
  expect(Number(maxAge?.slice("max-age=".length))).toBeGreaterThan(0);
  return value;
}

function expectClearedCookie(res: Response): void {
  const { value, attrs } = sessionCookie(res);
  expect(value).toBe("");
  expect(attrs).toContain("max-age=0");
  expect(attrs).toContain("path=/");
  expect(attrs).toContain("httponly");
}

async function login(target: ContractTarget, email: string, password = PASSWORD, ip?: string): Promise<Response> {
  return call(target, "POST", "/v1/auth/login", { body: { email, password }, ip });
}

async function signedIn(target: ContractTarget): Promise<{ cookie: string; userId: string; orgId: string; email: string }> {
  const user = await createUser({ role: "admin" });
  const res = await login(target, user.email);
  expect(res.status).toBe(200);
  return { cookie: expectSessionCookie(res), userId: user.userId, orgId: user.orgId, email: user.email };
}

function expectMe(body: MeResponse, userId: string, orgId: string): void {
  expect(Object.keys(body).sort()).toEqual([
    "capabilities",
    "isStorageConfigured",
    "maxMultipartUploadBytes",
    "maxUploadBytes",
    "organization",
    "user",
  ]);
  // Both doors name the same upload facts here: storage configured, the default blob limit.
  expect(body.isStorageConfigured).toBe(true);
  expect(body.maxUploadBytes).toBe(26_214_400);
  expect(body.maxMultipartUploadBytes).toBe(1_073_741_824);
  expect(body.user.id).toBe(userId);
  expect(typeof body.user.email).toBe("string");
  expect(typeof body.user.displayName).toBe("string");
  expect(body.organization.id).toBe(orgId);
  expect(typeof body.organization.name).toBe("string");
  expect(["owner", "admin", "member", "guest"]).toContain(body.organization.role);
  expect(Array.isArray(body.capabilities)).toBe(true);
  expectCamelCaseKeys(body);
}

describeContract("auth", (target) => {
  test("openapi.json documents the auth paths", () => {
    expect(Object.keys(openapi.paths)).toEqual(
      expect.arrayContaining([
        "/v1/auth/login",
        "/v1/auth/logout",
        "/v1/auth/me",
        "/v1/auth/invites/accept",
        "/v1/auth/password-resets/confirm",
      ]),
    );
  });

  test("GET /v1/auth/me without a session is 401 unauthenticated", async () => {
    const res = await call(target(), "GET", "/v1/auth/me");
    expect(res.headers.get("www-authenticate")).toBeTruthy();
    await expectErrorEnvelope(res, "unauthenticated");
    await expectErrorEnvelope(await call(target(), "GET", "/v1/auth/me", { cookie: "not-a-session" }), "unauthenticated");
  });

  test("login sets a host-only HttpOnly Secure Lax cookie and returns the session user", async () => {
    const user = await createUser({ role: "admin" });
    const res = await login(target(), user.email);
    expect(res.status).toBe(200);
    expectSessionCookie(res);
    const body = (await res.json()) as MeResponse;
    expectMe(body, user.userId, user.orgId);
    expect(body.user.email).toBe(user.email);
    expect(body.organization.role).toBe("admin");
  });

  test("GET /v1/auth/me returns the session user, organization and capabilities", async () => {
    const session = await signedIn(target());
    const res = await call(target(), "GET", "/v1/auth/me", { cookie: session.cookie });
    expect(res.status).toBe(200);
    expectMe((await res.json()) as MeResponse, session.userId, session.orgId);
  });

  test("the email is matched after trimming and lowercasing", async () => {
    const user = await createUser();
    const res = await login(target(), `  ${user.email.toUpperCase()} `);
    expect(res.status).toBe(200);
  });

  test("a wrong password and an unknown email are the same 401", async () => {
    const user = await createUser();
    await expectErrorEnvelope(await login(target(), user.email, "wrong password here"), "unauthenticated");
    await expectErrorEnvelope(await login(target(), uniqueEmail()), "unauthenticated");
    const invited = await createUser({ status: "invited" });
    await expectErrorEnvelope(await login(target(), invited.email), "unauthenticated");
    const gone = await createUser({ status: "deactivated" });
    await expectErrorEnvelope(await login(target(), gone.email), "unauthenticated");
  });

  test("a login body with an unknown field is 400 invalid_request", async () => {
    const res = await call(target(), "POST", "/v1/auth/login", {
      body: { email: uniqueEmail(), password: PASSWORD, remember: true },
    });
    await expectErrorEnvelope(res, "invalid_request");
  });

  test("logout revokes the session and clears the cookie", async () => {
    const session = await signedIn(target());
    const res = await call(target(), "POST", "/v1/auth/logout", { cookie: session.cookie, origin: WEB_ORIGIN });
    expect(res.status).toBe(204);
    expectClearedCookie(res);
    await expectErrorEnvelope(await call(target(), "GET", "/v1/auth/me", { cookie: session.cookie }), "unauthenticated");
  });

  test("logout without a session is 204 and clears the cookie", async () => {
    const res = await call(target(), "POST", "/v1/auth/logout");
    expect(res.status).toBe(204);
    expectClearedCookie(res);
  });

  test("a cookie request with a missing, null or foreign Origin is 403 and changes nothing", async () => {
    const session = await signedIn(target());
    for (const origin of [undefined, "null", EVIL_ORIGIN]) {
      const res = await call(target(), "POST", "/v1/auth/logout", { cookie: session.cookie, origin });
      await expectErrorEnvelope(res, "permission_denied");
    }
    const me = await call(target(), "GET", "/v1/auth/me", { cookie: session.cookie });
    expect(me.status).toBe(200);
  });

  test("a cookie request from a configured CORS origin passes the Origin guard", async () => {
    const session = await signedIn(target());
    const res = await call(target(), "POST", "/v1/auth/logout", { cookie: session.cookie, origin: CORS_ORIGIN });
    expect(res.status).toBe(204);
  });

  test("login from a foreign Origin is 403 even without a cookie", async () => {
    const user = await createUser();
    const res = await call(target(), "POST", "/v1/auth/login", {
      origin: EVIL_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    await expectErrorEnvelope(res, "permission_denied");
    const ok = await call(target(), "POST", "/v1/auth/login", {
      origin: WEB_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    expect(ok.status).toBe(200);
  });

  test("CORS preflight allows the configured origin with credentials and the three headers", async () => {
    const res = await target().fetch("/v1/auth/login", {
      method: "OPTIONS",
      headers: {
        origin: CORS_ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,idempotency-key,x-request-id",
      },
    });
    expect(res.status).toBeLessThan(300);
    expect(res.headers.get("access-control-allow-origin")).toBe(CORS_ORIGIN);
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    const allowed = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    for (const header of ["content-type", "idempotency-key", "x-request-id"]) expect(allowed).toContain(header);
  });

  test("CORS preflight from a foreign origin gets no Access-Control-Allow-Origin", async () => {
    const res = await target().fetch("/v1/auth/login", {
      method: "OPTIONS",
      headers: { origin: EVIL_ORIGIN, "access-control-request-method": "POST" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("a simple request from the configured origin gets credentialed CORS headers", async () => {
    const res = await target().fetch("/v1/auth/me", { headers: { origin: CORS_ORIGIN } });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe(CORS_ORIGIN);
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
  });

  test("ten failed logins lock the email, even with the right password from a new IP", async () => {
    const user = await createUser();
    for (let i = 0; i < 10; i++) {
      await expectErrorEnvelope(await login(target(), user.email, "wrong password here"), "unauthenticated");
    }
    const res = await login(target(), user.email);
    const retryAfter = Number(res.headers.get("retry-after"));
    expect(Number.isInteger(retryAfter) && retryAfter >= 1).toBe(true);
    await expectErrorEnvelope(res, "rate_limited");
  });

  test("thirty failures from one IP lock that IP and no other", async () => {
    const user = await createUser();
    const ip = freshIp();
    for (let i = 0; i < 30; i++) {
      await expectErrorEnvelope(await login(target(), uniqueEmail(), PASSWORD, ip), "unauthenticated");
    }
    await expectErrorEnvelope(await login(target(), user.email, PASSWORD, ip), "rate_limited");
    expect((await login(target(), user.email, PASSWORD, freshIp())).status).toBe(200);
  });

  test("an expired, idle or deactivated session is 401", async () => {
    const updates = [
      "UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1",
      "UPDATE sessions SET last_seen_at = now() - interval '259201 seconds' WHERE user_id = $1",
      "UPDATE users SET status = 'deactivated' WHERE id = $1",
    ];
    for (const update of updates) {
      const session = await signedIn(target());
      await exec(update, session.userId);
      await expectErrorEnvelope(await call(target(), "GET", "/v1/auth/me", { cookie: session.cookie }), "unauthenticated");
    }
  });

  test("accepting an invite sets the password and signs in once", async () => {
    const invite = await createInvite();
    const res = await call(target(), "POST", "/v1/auth/invites/accept", {
      body: { token: invite.token, password: PASSWORD, displayName: "Ada Lovelace" },
    });
    expect(res.status).toBe(200);
    const cookie = expectSessionCookie(res);
    const body = (await res.json()) as MeResponse;
    expectMe(body, invite.userId, invite.orgId);
    expect(body.user.displayName).toBe("Ada Lovelace");
    expect((await call(target(), "GET", "/v1/auth/me", { cookie })).status).toBe(200);
    expect((await login(target(), invite.email)).status).toBe(200);

    const again = await call(target(), "POST", "/v1/auth/invites/accept", {
      body: { token: invite.token, password: PASSWORD },
    });
    const error = await expectErrorEnvelope(again, "invalid_request");
    expect(error.error.errors?.map((e) => e.field)).toEqual(["/token"]);
  });

  test("a short invite password is 400 on /password and keeps the token usable", async () => {
    const invite = await createInvite();
    const res = await call(target(), "POST", "/v1/auth/invites/accept", {
      body: { token: invite.token, password: "short" },
    });
    const error = await expectErrorEnvelope(res, "invalid_request");
    expect(error.error.errors?.map((e) => e.field)).toEqual(["/password"]);
    const ok = await call(target(), "POST", "/v1/auth/invites/accept", {
      body: { token: invite.token, password: PASSWORD },
    });
    expect(ok.status).toBe(200);
  });

  test("an unknown invite token is 400 on /token", async () => {
    const res = await call(target(), "POST", "/v1/auth/invites/accept", {
      body: { token: "A".repeat(43), password: PASSWORD },
    });
    const error = await expectErrorEnvelope(res, "invalid_request");
    expect(error.error.errors?.map((e) => e.field)).toEqual(["/token"]);
  });

  test("a password reset replaces the password and revokes every session", async () => {
    const session = await signedIn(target());
    const token = await createResetToken(session.userId);
    const next = "a different long password";
    const res = await call(target(), "POST", "/v1/auth/password-resets/confirm", { body: { token, password: next } });
    expect(res.status).toBe(204);
    expectClearedCookie(res);
    await expectErrorEnvelope(await call(target(), "GET", "/v1/auth/me", { cookie: session.cookie }), "unauthenticated");
    await expectErrorEnvelope(await login(target(), session.email), "unauthenticated");
    expect((await login(target(), session.email, next)).status).toBe(200);

    const reuse = await call(target(), "POST", "/v1/auth/password-resets/confirm", { body: { token, password: PASSWORD } });
    const error = await expectErrorEnvelope(reuse, "invalid_request");
    expect(error.error.errors?.map((e) => e.field)).toEqual(["/token"]);
  });
});
