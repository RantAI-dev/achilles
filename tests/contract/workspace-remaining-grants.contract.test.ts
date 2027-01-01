// Contract for W4-23: a removed member's remaining direct grants — the Space manager's
// list over one person's direct grants on the Space's live assets, and the bounded
// remove-all through the single-removal path. Both targets: the demo door serves the
// same routes with the same rules (docs/cutover.md).
import { expect, setDefaultTimeout, test } from "bun:test";

import type { ErrorEnvelope } from "./harness.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { type Asset, syncOrgTuples } from "./workspace-fixtures.ts";

const SPACES = "/v1/workspace/spaces";
const ASSETS = "/v1/workspace/assets";

setDefaultTimeout(30_000);

interface RemainingGrant {
  grantId: string;
  assetId: string;
  assetTitle: string;
  role: string;
  grantedBy: string | null;
  createdAt: string;
}

interface RemainingPage {
  data: RemainingGrant[];
  nextCursor: string | null;
}

interface RemoveAllOutcome {
  removedCount: number;
  nextCursor: string | null;
}

function fieldsOf(envelope: ErrorEnvelope): string[] {
  return (envelope.error.errors ?? []).map((error) => error.field);
}

describeContract("workspace-spaces", (target) => {
  function remainingPath(spaceId: string, userId: string, rest = ""): string {
    return `${SPACES}/${spaceId}/members/${userId}/remaining-direct-grants${rest}`;
  }

  async function createAsset(caller: Person, title: string, spaceId?: string): Promise<Asset> {
    return json<Asset>(
      await api(target(), "POST", ASSETS, { cookie: caller.cookie, body: { kind: "base", title, spaceId } }),
      201,
    );
  }

  async function grant(caller: Person, assetId: string, email: string, role: string): Promise<void> {
    await json(
      await api(target(), "POST", `${ASSETS}/${assetId}/grants`, {
        cookie: caller.cookie,
        body: { email, role, notify: false },
      }),
      201,
    );
  }

  /** A private Space managed by its owner with `member` on its member rows, and one doc in it. */
  async function privateSpaceWithDoc(owner: Person, member: Person): Promise<{ spaceId: string; doc: Asset }> {
    const space = await json<{ id: string }>(
      await api(target(), "POST", SPACES, {
        cookie: owner.cookie,
        body: { name: "Private room", visibility: "private", managerIds: [owner.userId], memberIds: [member.userId] },
      }),
      201,
    );
    const doc = await createAsset(owner, "Budget plan", space.id);
    return { spaceId: space.id, doc };
  }

  test("the list shows only the removed member's direct grants on the Space's live assets", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const mira = await person(target(), "member", org.orgId);
    const { spaceId, doc } = await privateSpaceWithDoc(org.owner, mira);
    const roadmap = await createAsset(org.owner, "Roadmap", spaceId);
    const mine = await createAsset(org.owner, "My note");
    const stale = await createAsset(org.owner, "Old notes", spaceId);
    await grant(org.owner, doc.id, mira.email, "viewer");
    await grant(org.owner, roadmap.id, mira.email, "editor");
    await grant(org.owner, mine.id, mira.email, "viewer");
    await grant(org.owner, stale.id, mira.email, "viewer");
    await json(await api(target(), "POST", `${ASSETS}/${stale.id}/trash`, { cookie: org.owner.cookie }), 200);

    const removed = await api(target(), "DELETE", `${SPACES}/${spaceId}/members/${mira.userId}`, {
      cookie: org.owner.cookie,
    });
    expect(removed.status).toBe(204);

    const page = await json<RemainingPage>(
      await api(target(), "GET", remainingPath(spaceId, mira.userId), { cookie: org.owner.cookie }),
      200,
    );
    expectCamelCaseKeys(page);
    expect(page.nextCursor).toBeNull();
    expect(page.data.map((g) => [g.assetTitle, g.role])).toEqual([
      ["Budget plan", "viewer"],
      ["Roadmap", "editor"],
    ]);
    expect(page.data[0].assetId).toBe(doc.id);
  });

  test("only a Space manager may list or remove all: viewer 403, guest and stranger 404", async () => {
    const org = await orgWithRoles(target());
    const mira = await person(target(), "member", org.orgId);
    // After Mira exists: the company Space below reads her org tuples on the server.
    await syncOrgTuples(target(), org.orgId);
    const { spaceId, doc } = await privateSpaceWithDoc(org.owner, mira);
    await grant(org.owner, doc.id, mira.email, "viewer");

    // The member themself views the private Space but does not manage it: 403, not 404.
    await expectErrorEnvelope(
      await api(target(), "GET", remainingPath(spaceId, mira.userId), { cookie: mira.cookie }),
      "permission_denied",
    );
    await expectErrorEnvelope(
      await api(target(), "GET", remainingPath(spaceId, mira.userId), { cookie: org.guest.cookie }),
      "not_found",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", remainingPath(spaceId, mira.userId, "/remove-all"), { cookie: org.guest.cookie }),
      "not_found",
    );

    const stranger = await person(target(), "member");
    await expectErrorEnvelope(
      await api(target(), "GET", remainingPath(spaceId, mira.userId), { cookie: stranger.cookie }),
      "not_found",
    );

    // A company Space viewer who is not a manager is refused with 403 on both operations.
    const company = await json<{ id: string }>(
      await api(target(), "POST", SPACES, { cookie: org.owner.cookie, body: { name: "Open room", visibility: "company" } }),
      201,
    );
    await expectErrorEnvelope(
      await api(target(), "GET", remainingPath(company.id, mira.userId), { cookie: mira.cookie }),
      "permission_denied",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", remainingPath(company.id, mira.userId, "/remove-all"), { cookie: mira.cookie }),
      "permission_denied",
    );
  });

  test("pagination walks every grant once and refuses a bad cursor or id", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const mira = await person(target(), "member", org.orgId);
    const { spaceId, doc } = await privateSpaceWithDoc(org.owner, mira);
    await grant(org.owner, doc.id, mira.email, "viewer");
    for (const title of ["Charlie", "Delta"]) {
      const extra = await createAsset(org.owner, title, spaceId);
      await grant(org.owner, extra.id, mira.email, "viewer");
    }

    const titles: string[] = [];
    let cursor: string | null = null;
    for (;;) {
      const query = cursor === null ? "?limit=2" : `?limit=2&cursor=${encodeURIComponent(cursor)}`;
      const page = await json<RemainingPage>(
        await api(target(), "GET", `${remainingPath(spaceId, mira.userId)}${query}`, { cookie: org.owner.cookie }),
        200,
      );
      titles.push(...page.data.map((g) => g.assetTitle));
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(titles).toEqual(["Budget plan", "Charlie", "Delta"]);

    const badCursor = await api(target(), "GET", `${remainingPath(spaceId, mira.userId)}?cursor=nope`, {
      cookie: org.owner.cookie,
    });
    expect(badCursor.status).toBe(400);
    expect(fieldsOf((await badCursor.json()) as ErrorEnvelope)).toEqual(["/cursor"]);

    const badId = await api(target(), "GET", remainingPath("not-a-uuid", mira.userId), { cookie: org.owner.cookie });
    expect(badId.status).toBe(400);
    expect(fieldsOf((await badId.json()) as ErrorEnvelope)).toEqual(["/spaceId"]);
  });

  test("a cursor minted for another Space or person is refused on the list and on remove-all", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const mira = await person(target(), "member", org.orgId);
    const other = await person(target(), "member", org.orgId);
    const { spaceId, doc } = await privateSpaceWithDoc(org.owner, mira);
    await grant(org.owner, doc.id, mira.email, "viewer");
    for (const title of ["Charlie", "Delta"]) {
      const extra = await createAsset(org.owner, title, spaceId);
      await grant(org.owner, extra.id, mira.email, "viewer");
    }
    const elsewhere = await json<{ id: string }>(
      await api(target(), "POST", SPACES, { cookie: org.owner.cookie, body: { name: "Elsewhere", visibility: "company" } }),
      201,
    );

    const first = await json<RemainingPage>(
      await api(target(), "GET", `${remainingPath(spaceId, mira.userId)}?limit=2`, { cookie: org.owner.cookie }),
      200,
    );
    const cursor = first.nextCursor;
    expect(cursor).not.toBeNull();

    // The same cursor under another Space or another person: 400 on /cursor, both
    // operations, never a silent page of somebody else's grants.
    for (const path of [
      `${remainingPath(elsewhere.id, mira.userId)}?cursor=${encodeURIComponent(cursor!)}`,
      `${remainingPath(spaceId, other.userId)}?cursor=${encodeURIComponent(cursor!)}`,
    ]) {
      const refused = await api(target(), "GET", path, { cookie: org.owner.cookie });
      expect(refused.status).toBe(400);
      expect(fieldsOf((await refused.json()) as ErrorEnvelope)).toEqual(["/cursor"]);
    }
    for (const path of [
      `${remainingPath(elsewhere.id, mira.userId, "/remove-all")}?cursor=${encodeURIComponent(cursor!)}`,
      `${remainingPath(spaceId, other.userId, "/remove-all")}?cursor=${encodeURIComponent(cursor!)}`,
    ]) {
      const refused = await api(target(), "POST", path, { cookie: org.owner.cookie });
      expect(refused.status).toBe(400);
      expect(fieldsOf((await refused.json()) as ErrorEnvelope)).toEqual(["/cursor"]);
    }

    // In its own scope the cursor still continues the walk.
    const continued = await json<RemoveAllOutcome>(
      await api(
        target(),
        "POST",
        `${remainingPath(spaceId, mira.userId, "/remove-all")}?cursor=${encodeURIComponent(cursor!)}`,
        { cookie: org.owner.cookie },
      ),
      200,
    );
    expect(continued).toEqual({ removedCount: 1, nextCursor: null });
  });

  test("remove-all deletes through the single path, audits once per grant, and repeats to zero", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const mira = await person(target(), "member", org.orgId);
    const { spaceId, doc } = await privateSpaceWithDoc(org.owner, mira);
    const roadmap = await createAsset(org.owner, "Roadmap", spaceId);
    const mine = await createAsset(org.owner, "My note");
    await grant(org.owner, doc.id, mira.email, "viewer");
    await grant(org.owner, roadmap.id, mira.email, "editor");
    await grant(org.owner, mine.id, mira.email, "viewer");
    const removed = await api(target(), "DELETE", `${SPACES}/${spaceId}/members/${mira.userId}`, {
      cookie: org.owner.cookie,
    });
    expect(removed.status).toBe(204);
    const auditsBefore = (await target().fixtures.auditActions(org.orgId)).filter(
      (action) => action === "workspace.asset_unshared",
    ).length;

    const outcome = await json<RemoveAllOutcome>(
      await api(target(), "POST", remainingPath(spaceId, mira.userId, "/remove-all"), { cookie: org.owner.cookie }),
      200,
    );
    expect(outcome).toEqual({ removedCount: 2, nextCursor: null });

    const audits = await target().fixtures.auditActions(org.orgId);
    expect(audits.filter((action) => action === "workspace.asset_unshared").length).toBe(auditsBefore + 2);

    // The removed member can no longer open the file; the My Drive grant was never in scope.
    await expectErrorEnvelope(
      await api(target(), "GET", `${ASSETS}/${doc.id}`, { cookie: mira.cookie }),
      "not_found",
    );
    await json(await api(target(), "GET", `${ASSETS}/${mine.id}`, { cookie: mira.cookie }), 200);

    const again = await json<RemoveAllOutcome>(
      await api(target(), "POST", remainingPath(spaceId, mira.userId, "/remove-all"), { cookie: org.owner.cookie }),
      200,
    );
    expect(again.removedCount).toBe(0);
    const auditsAfter = await target().fixtures.auditActions(org.orgId);
    expect(auditsAfter.filter((action) => action === "workspace.asset_unshared").length).toBe(auditsBefore + 2);
  });
});
