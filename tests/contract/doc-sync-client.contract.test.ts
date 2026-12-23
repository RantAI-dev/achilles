// The web's own sync client (apps/web/src/lib/docSync) against the server and the demo, through the
// same `openDocSocket` and HTTP transport the app uses. Each "tab" is one person with their own list
// of sessions; `cut` takes its network away and `mend` gives it back.
//
// The client's documents are made by another copy of yjs than the fixtures' (ESM, not CJS), so the
// two only ever exchange bytes and printed XML.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";

import { openDocSocket } from "../../apps/web/src/api/docSocket.ts";
import { createFetchTransport } from "../../apps/web/src/api/http.ts";
import { createBrowserDocDeps } from "../../apps/web/src/lib/docSync/browserDeps.ts";
import { createDocSessions, type DocSessions } from "../../apps/web/src/lib/docSync/sessions.ts";
import { addParagraph, fragmentOf, paragraph, pmLines } from "../../apps/web/src/lib/docSync/__tests__/support/docs.ts";
import { contentOf, fillShared, Ledger, lettersWrong, seeded, Writer } from "../../apps/web/src/lib/docSync/__tests__/support/randomEdits.ts";
import type { DocSession, DocSocket, PeerAwareness } from "../../apps/web/src/lib/docSync/types.ts";
import { docOfState, fetchState, FIXTURE_DISPLAY_NAME, grantWithId, deleteGrant, type GrantRole, ownedDoc, setGrantRole, xmlOf } from "./crdt-fixtures.ts";
import { nameLive, restore } from "./crdt-versions-fixtures.ts";
import { DOC_SYNC } from "./doc-sync-doors.ts";
import { createThread } from "./doc-comments-fixtures.ts";
import { WEB_ORIGIN } from "./fixtures.ts";
import { type ContractTarget, describeContract } from "./harness.ts";
import { json, type Person, person } from "./org-fixtures.ts";
import { logout, wsUrl } from "./ws-fixtures.ts";

setDefaultTimeout(30_000);

interface Tab {
  who: Person;
  sessions: DocSessions;
  open(assetId: string): DocSession;
  cut(): void;
  mend(): void;
}

const tabs: Tab[] = [];
afterEach(() => {
  for (const tab of tabs.splice(0)) tab.sessions.destroyAll();
});

function newTab(target: ContractTarget, who: Person): Tab {
  const transport = createFetchTransport({
    baseUrl: "",
    fetch: (async (path: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("cookie", `achilles_session=${who.cookie}`);
      headers.set("origin", WEB_ORIGIN);
      return target.fetch(path, { ...init, headers });
    }) as typeof fetch,
  });
  // A constructor may return another object: the target's socket, with the app's Origin.
  const TargetSocket = function (url: string) {
    return target.openSocket(url, { origin: WEB_ORIGIN });
  } as unknown as new (url: string) => WebSocket;

  let online = true;
  const listeners = new Set<() => void>();
  const drops = new Set<() => void>();
  const openSocket = (assetId: string): DocSocket => {
    const inner = openDocSocket(wsUrl(`/v1/crdt/${assetId}/ws`), TargetSocket);
    const outer: DocSocket = {
      onOpen: null,
      onMessage: null,
      onClose: null,
      send: (data) => inner.send(data),
      close: () => inner.close(),
    };
    const drop = () => {
      drops.delete(drop);
      inner.onOpen = inner.onMessage = inner.onClose = null;
      inner.close();
      outer.onClose?.(1006);
    };
    inner.onOpen = () => outer.onOpen?.();
    inner.onMessage = (data) => outer.onMessage?.(data);
    inner.onClose = (code) => {
      drops.delete(drop);
      outer.onClose?.(code);
    };
    drops.add(drop);
    return outer;
  };
  const deps = createBrowserDocDeps({ transport, openSocket });
  const sessions = createDocSessions({
    ...deps,
    // The shortest wait the backoff can draw.
    random: () => 0,
    page: {
      online: () => online,
      visible: () => true,
      onChange(run) {
        listeners.add(run);
        return () => listeners.delete(run);
      },
    },
  });
  const tell = () => {
    for (const run of [...listeners]) run();
  };
  const tab: Tab = {
    who,
    sessions,
    open: (assetId) => sessions.open(who.userId, assetId, "Launch plan").session,
    cut() {
      online = false;
      tell();
      for (const drop of [...drops]) drop();
    },
    mend() {
      online = true;
      tell();
    },
  };
  tabs.push(tab);
  return tab;
}

/** Waits for something that must come. */
async function until(what: string, holds: () => boolean | Promise<boolean>, seen: () => unknown, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await holds())) {
    if (Date.now() > deadline) throw new Error(`not ${what} after ${ms} ms: ${JSON.stringify(seen())}`);
    await Bun.sleep(10);
  }
}

const shown = (session: DocSession) => {
  const { doc: _, ...rest } = session.getSnapshot();
  return rest;
};

const text = (session: DocSession): string => {
  const { doc } = session.getSnapshot();
  return doc ? fragmentOf(doc).toString() : "";
};

const isLive = (session: DocSession) => session.getSnapshot().phase === "live";
const settled = (session: DocSession) => isLive(session) && session.getSnapshot().unsent === 0;

async function live(...sessions: DocSession[]): Promise<void> {
  for (const session of sessions) await until("live", () => isLive(session), () => shown(session));
}

function type(session: DocSession, words: string): void {
  const { doc, editable } = session.getSnapshot();
  if (!doc || !editable) throw new Error(`cannot type: ${JSON.stringify(shown(session))}`);
  addParagraph(doc, words);
}

async function sees(session: DocSession, words: string): Promise<void> {
  await until(`showing "${words}"`, () => text(session).includes(words), () => text(session));
}

/** After many cuts the two may need more than one reconnect to agree. */
const RANDOM_AGREE_MS = 20_000;

const times = (haystack: string, needle: string) => haystack.split(needle).length - 1;

/** A document, its owner's tab and the tab of a second person with `role`, both live. */
async function two(target: ContractTarget, role: GrantRole = "editor") {
  const { owner, asset } = await ownedDoc(target);
  const other = await person(target, "member", owner.orgId);
  const grantId = await grantWithId(target, owner, asset.id, other, role);
  const mine = newTab(target, owner);
  const theirs = newTab(target, other);
  const a = mine.open(asset.id);
  const b = theirs.open(asset.id);
  await live(a, b);
  const stored = async () => xmlOf(docOfState((await fetchState(target, owner, asset.id)).update));
  return { owner, other, asset, grantId, mine, theirs, a, b, stored };
}

/** Waits until both show what the server holds. */
async function agree(stored: () => Promise<string>, sessions: DocSession[], ms?: number): Promise<string> {
  await until(
    "in step with the server",
    async () => {
      if (!sessions.every(settled)) return false;
      const held = await stored();
      return sessions.every((session) => text(session) === held);
    },
    () => sessions.map((session) => ({ ...shown(session), text: text(session) })),
    ms,
  );
  return stored();
}

describeContract(DOC_SYNC, (target) => {
  test("two people open a document and each sees what the other types", async () => {
    const { a, b, stored } = await two(target());
    type(a, "Venue is booked");
    await sees(b, "Venue is booked");
    type(b, "Catering is next");
    await sees(a, "Catering is next");
    const held = await agree(stored, [a, b]);
    expect(times(held, "Venue is booked")).toBe(1);
    expect(times(held, "Catering is next")).toBe(1);
  });

  test("what is typed while the connection is cut arrives once when it is back", async () => {
    const { mine, a, b, stored } = await two(target());
    // Sent, and cut before any answer can come: it may or may not have reached the server.
    type(a, "Sent as the train left");
    mine.cut();
    type(a, "Written in the tunnel");
    type(b, "Written at the desk");
    await sees(b, "Written at the desk");
    expect(a.getSnapshot().unsent).toBeGreaterThan(0);
    mine.mend();
    const held = await agree(stored, [a, b]);
    for (const line of ["Sent as the train left", "Written in the tunnel", "Written at the desk"]) {
      expect([line, times(held, line)]).toEqual([line, 1]);
    }
    expect(a.getSnapshot().notice).toBeNull();
  });

  test("a viewer follows along and cannot edit", async () => {
    const { a, b, stored } = await two(target(), "viewer");
    expect(b.getSnapshot()).toMatchObject({ role: "viewer", editable: false, notice: null });
    type(a, "Read this before Friday");
    await sees(b, "Read this before Friday");
    await agree(stored, [a, b]);
  });

  test("a person lowered to viewer is told, and can no longer edit", async () => {
    const { owner, asset, grantId, a, b } = await two(target());
    type(a, "Kickoff notes");
    await sees(b, "Kickoff notes");
    await setGrantRole(target(), owner, asset.id, grantId, "viewer");
    await until("told", () => b.getSnapshot().notice !== null, () => shown(b));
    expect(b.getSnapshot()).toMatchObject({ notice: { kind: "accessLost", canRead: true }, editable: false });
    await sees(b, "Kickoff notes");
  });

  test("a viewer raised to editor writes without joining again", async () => {
    const { owner, asset, grantId, a, b, stored } = await two(target(), "viewer");
    const { doc } = b.getSnapshot();
    expect(b.getSnapshot()).toMatchObject({ role: "viewer", editable: false });
    await setGrantRole(target(), owner, asset.id, grantId, "editor");
    await until("raised", () => b.getSnapshot().editable, () => shown(b));
    // A second join would have brought a fresh copy or left this phase.
    expect(b.getSnapshot()).toMatchObject({ phase: "live", role: "editor", notice: null });
    expect(b.getSnapshot().doc).toBe(doc);
    type(b, "Agenda from the new editor");
    await sees(a, "Agenda from the new editor");
    expect(await agree(stored, [a, b])).toBe("<paragraph>Agenda from the new editor</paragraph>");
  });

  test("a person whose access is removed is told the document can no longer be read", async () => {
    const { owner, asset, grantId, b } = await two(target());
    await deleteGrant(target(), owner, asset.id, grantId);
    await until(
      "told",
      () => {
        const { notice } = b.getSnapshot();
        return notice?.kind === "accessLost" && !notice.canRead;
      },
      () => shown(b),
    );
    expect(b.getSnapshot().editable).toBe(false);
  });

  test("a restore by someone else is announced and shows the restored text", async () => {
    const { owner, asset, a, b, stored } = await two(target());
    type(a, "The agreed plan");
    await agree(stored, [a, b]);
    const version = await nameLive(target(), owner, asset.id, "Agreed");
    type(a, "A change to take back");
    await sees(b, "A change to take back");
    const { generation } = await fetchState(target(), owner, asset.id);
    await json(await restore(target(), owner, asset.id, version.id, { expectedGeneration: generation }), 200);
    await until("told", () => b.getSnapshot().notice !== null, () => shown(b));
    expect(b.getSnapshot().notice).toEqual({ kind: "restored", by: "someone" });
    const held = await agree(stored, [a, b]);
    expect(held).toBe("<paragraph>The agreed plan</paragraph>");
    expect(b.getSnapshot().generation).toBeGreaterThan(generation);
  });

  test("a restore started here is announced as one's own", async () => {
    const { owner, asset, a, b, stored } = await two(target());
    type(a, "The agreed plan");
    await agree(stored, [a, b]);
    const version = await nameLive(target(), owner, asset.id, "Agreed");
    type(a, "A change to take back");
    await agree(stored, [a, b]);
    const { generation } = await fetchState(target(), owner, asset.id);
    a.restoreStarted();
    await json(await restore(target(), owner, asset.id, version.id, { expectedGeneration: generation }), 200);
    a.restoreSettled({ kind: "restored", generation: (await fetchState(target(), owner, asset.id)).generation });
    await until("told", () => a.getSnapshot().notice !== null, () => shown(a));
    expect(a.getSnapshot().notice).toEqual({ kind: "restored", by: "me" });
    expect(await agree(stored, [a, b])).toBe("<paragraph>The agreed plan</paragraph>");
  });

  test("a refused change is offered back as text, and editing goes on without it", async () => {
    const { a, b, stored } = await two(target());
    type(b, "Accepted line");
    await agree(stored, [a, b]);
    const { doc } = b.getSnapshot();
    const odd = paragraph("Big announcement");
    odd.setAttribute("onclick", "alert()");
    fragmentOf(doc!).push([odd]);
    await until("refused", () => b.getSnapshot().recovery !== null, () => shown(b));
    expect(b.getSnapshot()).toMatchObject({ notice: { kind: "changeRefused", why: "invalid" }, editable: false });
    expect(pmLines(b.getSnapshot().recovery!.blocks)).toContain("Big announcement");

    b.continueEditing();
    await live(b);
    expect(text(b)).toBe("<paragraph>Accepted line</paragraph>");
    type(b, "Smaller announcement");
    const held = await agree(stored, [a, b]);
    expect(held).toContain("Smaller announcement");
    expect(held).not.toContain("Big announcement");
  });

  test("a session that ends is reported as signed out", async () => {
    const { other, b } = await two(target());
    await logout(target(), other);
    await until("signed out", () => b.getSnapshot().notice?.kind === "signedOut", () => shown(b));
    expect(b.getSnapshot()).toMatchObject({ phase: "stopped", editable: false });
  });

  test("presence carries the name and role of the session, not what the client claims", async () => {
    const { owner, a, b } = await two(target());
    const peers: PeerAwareness[] = [];
    b.onAwareness((peer) => peers.push(peer));
    a.setAwareness({ caret: 3, displayName: "Somebody Else" });
    await until("told of a presence", () => peers.some((peer) => peer.state !== null), () => peers);
    expect(peers.at(-1)).toMatchObject({
      userId: owner.userId,
      displayName: FIXTURE_DISPLAY_NAME,
      role: "editor",
      state: { caret: 3 },
    });
  });

  test("a new comment thread reaches an open document as a hint", async () => {
    const { owner, asset, b } = await two(target(), "commenter");
    const hints: (string | null)[] = [];
    b.onComments((threadId) => hints.push(threadId));
    const { generation } = await fetchState(target(), owner, asset.id);
    const thread = await createThread(target(), owner, asset.id, { generation });
    await until("hinted", () => hints.includes(thread.id), () => hints);
  });

  for (const seed of [7, 2024]) {
    test(`two people typing at random through cut connections end up the same (seed ${seed})`, async () => {
      const { mine, theirs, a, b, stored } = await two(target());
      const random = seeded(seed);
      const ledger = new Ledger();
      const people = [mine, theirs].map((tab, index) => ({
        tab,
        session: [a, b][index],
        writer: new Writer(random, ledger, index),
        away: 0,
      }));
      fillShared(a.getSnapshot().doc!);
      await agree(stored, [a, b], RANDOM_AGREE_MS);
      let cuts = 0;
      for (let step = 0; step < 120; step += 1) {
        const one = people[random(2)];
        if (one.away === 0 && random(100) < 6) {
          one.tab.cut();
          one.away = 4 + random(8);
          cuts += 1;
        }
        const { doc, editable } = one.session.getSnapshot();
        if (doc && editable) one.writer.act(doc);
        for (const each of people) {
          if (each.away > 0 && --each.away === 0) each.tab.mend();
        }
        // Lets frames travel between the changes.
        await Bun.sleep(3);
      }
      for (const each of people) if (each.away > 0) each.tab.mend();
      expect(cuts).toBeGreaterThan(0);
      await agree(stored, [a, b], RANDOM_AGREE_MS);
      const [first, second] = [a, b].map((session) => session.getSnapshot().doc!);
      expect(contentOf(fragmentOf(first))).toEqual(contentOf(fragmentOf(second)));
      expect(lettersWrong(first, ledger)).toEqual({ missing: [], repeated: [], returned: [] });
      expect([a.getSnapshot().notice, b.getSnapshot().notice]).toEqual([null, null]);
    }, 60_000);
  }
});
