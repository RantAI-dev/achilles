// Contract for the icon and colour of teams, departments and user groups: owners and admins pick
// them, everyone who reads the row sees them, and a row nobody touched carries neither field.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { allPages, api, json, orgWithRoles, type Person } from "./org-fixtures.ts";
import { workApi } from "./work-v7-fixtures.ts";

interface Row {
  id: string;
  name: string;
  icon?: string;
  color?: string;
}

const handle = () => `a-${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;

const KINDS = [
  { path: "/v1/teams", body: (lead: Person) => ({ handle: handle(), name: "Launch", leadId: lead.userId }) },
  { path: "/v1/departments", body: () => ({ name: `Launch ${handle()}` }) },
  { path: "/v1/user-groups", body: () => ({ handle: handle(), name: "Launch" }) },
];

setDefaultTimeout(30_000);

describeContract("contacts", (target) => {
  const fields = async (res: Response) =>
    ((await expectErrorEnvelope(res, "invalid_request")).error.errors ?? []).map((e) => e.field).sort();

  for (const { path, body } of KINDS) {
    const send = (caller: Person, method: string, to: string, data: unknown) =>
      api(target(), method, to, { cookie: caller.cookie, body: data });

    test(`${path}: an icon and a colour are created, read, changed one by one and cleared`, async () => {
      const org = await orgWithRoles(target());
      const plain = await json<Row>(await send(org.admin, "POST", path, body(org.member)), 201);
      expect(plain).not.toHaveProperty("icon");
      expect(plain).not.toHaveProperty("color");

      const made = await json<Row>(await send(org.admin, "POST", path, { ...body(org.member), icon: "rocket", color: "orange" }), 201);
      expect(made).toMatchObject({ icon: "rocket", color: "orange" });
      const seen = (await allPages<Row>(target(), org.member.cookie, path)).find((row) => row.id === made.id);
      expect(seen).toMatchObject({ icon: "rocket", color: "orange" });

      const at = `${path}/${made.id}`;
      expect(await json<Row>(await send(org.owner, "PATCH", at, { icon: "👩‍💻" }), 200)).toMatchObject({ icon: "👩‍💻", color: "orange" });
      // A change of something else keeps the pick.
      expect(await json<Row>(await send(org.admin, "PATCH", at, { name: `Renamed ${handle()}` }), 200)).toMatchObject({ icon: "👩‍💻", color: "orange" });
      const cleared = await json<Row>(await send(org.admin, "PATCH", at, { icon: null }), 200);
      expect(cleared).not.toHaveProperty("icon");
      expect(cleared.color).toBe("orange");
    });

    test(`${path}: bad values name their fields, and a member may not change the icon`, async () => {
      const org = await orgWithRoles(target());
      const made = await json<Row>(await send(org.admin, "POST", path, { ...body(org.owner), icon: "star" }), 201);
      const at = `${path}/${made.id}`;
      for (const icon of ["", "<b>", "Not A Name", "🚀 launch", "abc🚀", "x".repeat(41)]) {
        expect(await fields(await send(org.admin, "PATCH", at, { icon, color: "#ff0000" }))).toEqual(["/color", "/icon"]);
      }
      expect(await fields(await send(org.admin, "POST", path, { ...body(org.owner), icon: "nope!", color: "beige" }))).toEqual(["/color", "/icon"]);
      await expectErrorEnvelope(await send(org.member, "PATCH", at, { icon: "rocket" }), "permission_denied");
      const kept = (await allPages<Row>(target(), org.member.cookie, path)).find((row) => row.id === made.id);
      expect(kept?.icon).toBe("star");
    });
  }

  test("a team made from Work keeps its icon and colour in People", async () => {
    const org = await orgWithRoles(target());
    const request = (look: object) => ({
      team: { name: "Social", handle: handle(), leadId: org.member.userId, memberIds: [org.member.userId], autoSpace: false, ...look },
      settings: { template: "Marketing", defaultView: "Calendar" },
      context: null,
      assignment: null,
    });
    const work = workApi(target(), org.owner);
    const made = await json<{ teamId: string }>(await work("POST", "/work-teams", request({ icon: "megaphone", color: "pink" })), 201);
    const team = await json<Row>(await api(target(), "GET", `/v1/teams/${made.teamId}`, { cookie: org.member.cookie }), 200);
    expect(team).toMatchObject({ icon: "megaphone", color: "pink" });
    await expectErrorEnvelope(await work("POST", "/work-teams", request({ color: "beige" })), "invalid_request");
  });
});
