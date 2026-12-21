import { appendFileSync } from "node:fs";

/**
 * Long-lived tc sidecars for the connection-mark measurement: one per target network
 * namespace, created once at driver start-up so applying or clearing shaping is a
 * `docker exec` instead of a fresh `docker run` per change.
 */

export interface TcStamp {
  startedAt: number; // wall-clock ms just before both exec calls started
  doneAt: number; // wall-clock ms when both exec calls had returned
  qdiscShaped?: string; // verified `tc qdisc show dev eth0` output on clear
  qdiscLivekit?: string;
}

async function dockerCmd(args: string[]): Promise<string> {
  const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const errTextPromise = new Response(proc.stderr).text();
  const outTextPromise = new Response(proc.stdout).text();
  const code = await proc.exited;
  const errText = (await errTextPromise).trim();
  if (code !== 0) throw new Error(`docker ${args.join(" ")} failed: ${errText}`);
  return (await outTextPromise).trim();
}

/**
 * Create the per-run named sidecars. Never removes a pre-existing container name: if a
 * name already exists, `docker run` fails. Each sidecar is registered in `createdSidecars`
 * (and appended to `createdFile`, if given) only after `docker run` succeeds.
 */
export async function createTcSidecars(
  shapedSidecar: string,
  livekitSidecar: string,
  shapedContainer: string,
  livekitContainer: string,
  image: string,
  createdSidecars: string[],
  createdFile?: string,
  runToken?: string,
): Promise<void> {
  const targets: [string, string][] = [
    [shapedSidecar, shapedContainer],
    [livekitSidecar, livekitContainer],
  ];
  for (const [name, target] of targets) {
    const args = ["run", "-d", "--name", name];
    if (runToken) args.push("--label", `achilles.w3128.run=${runToken}`);
    args.push(
      "--network", `container:${target}`,
      "--cap-add", "NET_ADMIN",
      "--entrypoint", "sleep", image, "infinity",
    );
    await dockerCmd(args);
    createdSidecars.push(name);
    if (createdFile) appendFileSync(createdFile, `${name}\n`);
  }
}

/** Remove only sidecars that this run actually created. */
export async function removeTcSidecars(createdSidecars: string[]): Promise<void> {
  if (createdSidecars.length === 0) return;
  const names = [...createdSidecars];
  createdSidecars.length = 0;
  await dockerCmd(["rm", "-fv", ...names]).catch(() => {});
}

async function tcExec(sidecar: string, script: string): Promise<string> {
  try {
    return await dockerCmd(["exec", sidecar, "sh", "-c", script]);
  } catch (e) {
    throw new Error(`tc in ${sidecar} failed: ${(e as Error).message}`);
  }
}

async function clearOne(sidecar: string): Promise<string> {
  await tcExec(sidecar, "tc qdisc del dev eth0 root 2>/dev/null || true");
  const shown = await tcExec(sidecar, "tc qdisc show dev eth0");
  if (/\bnetem\b/i.test(shown)) {
    throw new Error(`netem qdisc still present in ${sidecar} after clear: ${shown}`);
  }
  return shown;
}

/**
 * Apply or clear bidirectional shaping: shaped-browser egress (CDP sport 9222 exempt) and
 * LiveKit egress to the shaped IP only.
 *
 * Clearing deletes the root qdisc outright (`tc qdisc del dev eth0 root`) and verifies
 * `tc qdisc show dev eth0` has no `netem`, because `tc qdisc change ... netem delay 0ms`
 * leaves prior parameters such as `rate 400kbit` active in Linux `sch_netem.c`.
 * Applying rebuilds the prio + filter + netem tree cleanly with `replace` so no parameter
 * from an earlier scenario can survive.
 */
export async function tcSet(
  params: string | null,
  shapedSidecar: string,
  livekitSidecar: string,
  shapedIp: string,
): Promise<TcStamp> {
  const startedAt = Date.now();
  if (params === null) {
    const [qdiscShaped, qdiscLivekit] = await Promise.all([
      clearOne(shapedSidecar),
      clearOne(livekitSidecar),
    ]);
    return { startedAt, doneAt: Date.now(), qdiscShaped, qdiscLivekit };
  }
  // Install the prio root and exemption/target filter before attaching netem so CDP sport
  // 9222 on the shaped browser and non-shaped traffic on LiveKit never hit netem.
  await Promise.all([
    tcExec(shapedSidecar,
      "tc qdisc del dev eth0 root 2>/dev/null || true; " +
      "tc qdisc replace dev eth0 root handle 1: prio bands 3 priomap 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 && " +
      "tc filter add dev eth0 parent 1: protocol ip prio 1 u32 match ip sport 9222 0xffff flowid 1:1 && " +
      `tc qdisc replace dev eth0 parent 1:2 handle 20: netem ${params}`),
    tcExec(livekitSidecar,
      "tc qdisc del dev eth0 root 2>/dev/null || true; " +
      "tc qdisc replace dev eth0 root handle 1: prio bands 3 priomap 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 && " +
      `tc filter add dev eth0 parent 1: protocol ip prio 1 u32 match ip dst ${shapedIp}/32 flowid 1:3 && ` +
      `tc qdisc replace dev eth0 parent 1:3 handle 30: netem ${params}`),
  ]);
  return { startedAt, doneAt: Date.now() };
}
