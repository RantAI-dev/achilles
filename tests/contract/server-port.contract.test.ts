// Contract for the shared startServer helper (seed-fixtures.ts): a start must prove the process
// owns its port, so a taken port fails loudly instead of the loser server's /health poll being
// answered by the winner's server — which would point the test at the wrong server and database.
// Runs in the normal pool against the already-migrated TEST_DATABASE_URL database. The sessions are
// pinned read-only because a live second server on this shared database would otherwise race the
// one contract server for outbox rows (FOR UPDATE SKIP LOCKED) and steal WebSocket frames other
// files wait for; /health never touches the database, so nothing here needs to write.
import { describe, expect, test } from "bun:test";

import { SLOW, freePort, startServer } from "./seed-fixtures.ts";

function adminUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  return url;
}

const DATABASE_URL = `${adminUrl()}${adminUrl().includes("?") ? "&" : "?"}options=-c%20default_transaction_read_only%3Don`;

describe("startServer port safety (server binary)", () => {
  test("a second server on a taken port fails instead of talking to the first", async () => {
    const port = freePort();
    const impostor = Bun.serve({
      port,
      fetch: (request) =>
        new URL(request.url).pathname === "/health" ? new Response("impostor") : new Response("not found", { status: 404 }),
    });
    try {
      await expect(startServer(DATABASE_URL, { port })).rejects.toThrow(/failed to bind listener/);
    } finally {
      impostor.stop(true);
    }
  }, SLOW);

  test("a server on a free port answers from its own process", async () => {
    const server = await startServer(DATABASE_URL);
    try {
      expect((await fetch(`${server.base}/health`)).status).toBe(200);
    } finally {
      server.stop();
    }
    for (let i = 0; i < 50; i++) {
      try {
        await fetch(`${server.base}/health`);
        await Bun.sleep(100);
      } catch {
        return;
      }
    }
    throw new Error("the port still answered /health after stop()");
  }, SLOW);
});
