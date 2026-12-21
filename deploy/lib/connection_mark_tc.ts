/**
 * Long-lived tc sidecars for the connection-mark measurement: one per target network
 * namespace, created once at driver start-up so applying or clearing shaping is a
 * `docker exec` instead of a fresh `docker run` per change.
 */
export const TC_SHAPED_SIDECAR = "achilles-w3128-cm-tc-shaped";
export const TC_LIVEKIT_SIDECAR = "achilles-w3128-cm-tc-livekit";

export interface TcStamp {
  startedAt: number; // wall-clock ms just before both exec calls started
  doneAt: number; // wall-clock ms when both exec calls had returned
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

/** Create the named sidecars (removing stale ones from a crashed run of this harness first). */
export async function createTcSidecars(shapedContainer: string, livekitContainer: string, image: string): Promise<void> {
  const targets: [string, string][] = [
    [TC_SHAPED_SIDECAR, shapedContainer],
    [TC_LIVEKIT_SIDECAR, livekitContainer],
  ];
  for (const [name, target] of targets) {
    await dockerCmd(["rm", "-f", name]).catch(() => {});
    await dockerCmd(["run", "-d", "--name", name, "--network", `container:${target}`, "--cap-add", "NET_ADMIN", "--entrypoint", "sleep", image, "infinity"]);
  }
}

export async function removeTcSidecars(): Promise<void> {
  await dockerCmd(["rm", "-fv", TC_SHAPED_SIDECAR, TC_LIVEKIT_SIDECAR]).catch(() => {});
}

async function tcExec(sidecar: string, script: string): Promise<void> {
  try {
    await dockerCmd(["exec", sidecar, "sh", "-c", script]);
  } catch (e) {
    throw new Error(`tc in ${sidecar} failed: ${(e as Error).message}`);
  }
}

/**
 * Shaping both directions: shaped-browser egress (CDP sport 9222 exempt) and LiveKit egress
 * to the shaped IP only. Both execs run in parallel; the returned stamp brackets them.
 */
export async function tcSet(params: string | null, shapedSidecar: string, livekitSidecar: string, shapedIp: string): Promise<TcStamp> {
  const startedAt = Date.now();
  if (params === null) {
    await Promise.all([
      tcExec(shapedSidecar,
        "tc qdisc add dev eth0 root handle 1: prio bands 3 priomap 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 && " +
        "tc qdisc add dev eth0 parent 1:2 handle 20: netem delay 0ms && " +
        "tc filter add dev eth0 parent 1: protocol ip prio 1 u32 match ip sport 9222 0xffff flowid 1:1"),
      tcExec(livekitSidecar,
        "tc qdisc add dev eth0 root handle 1: prio bands 3 priomap 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 && " +
        "tc qdisc add dev eth0 parent 1:3 handle 30: netem delay 0ms && " +
        `tc filter add dev eth0 parent 1: protocol ip prio 1 u32 match ip dst ${shapedIp}/32 flowid 1:3`),
    ]);
    return { startedAt, doneAt: Date.now() };
  }
  await Promise.all([
    tcExec(shapedSidecar, `tc qdisc change dev eth0 parent 1:2 handle 20: netem ${params}`),
    tcExec(livekitSidecar, `tc qdisc change dev eth0 parent 1:3 handle 30: netem ${params}`),
  ]);
  return { startedAt, doneAt: Date.now() };
}
