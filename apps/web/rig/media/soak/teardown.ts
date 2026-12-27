/** Ordered teardown so `report.md` is written even when log collection or Docker cleanup fails. */
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { LABEL } from '../stack/docker.ts';

export interface TeardownDeps {
  run: string;
  outDir: string;
  finish: () => Promise<void>;
  saveLogs: () => Promise<void>;
  writeReport: () => { exitCode: number; markdown: string };
  sweep: () => Promise<void>;
  cleanupTemp: () => void;
  print?: (text: string) => void;
}

export async function teardownSoak(deps: TeardownDeps): Promise<number> {
  const print = deps.print ?? ((text: string) => console.log(text));
  let exitCode = 1;
  let logError: string | null = null;

  await deps.finish().catch(() => {});

  try {
    await deps.saveLogs();
  } catch (err) {
    logError = String(err);
    print(`warning: saving logs failed: ${logError}`);
  }

  const reportPath = join(deps.outDir, 'report.md');
  try {
    const built = deps.writeReport();
    exitCode = built.exitCode;
    if (logError) {
      appendFileSync(reportPath, `\nCleanup note: saving container logs failed: ${logError}\n`);
    }
    print(`\n${built.markdown}`);
  } catch (err) {
    print(`warning: generating report failed: ${String(err)}`);
  }

  try {
    await deps.sweep();
  } catch (err) {
    const line =
      `\nCleanup failed: ${String(err)}\n` +
      `Leftovers: docker ps -a --filter label=${LABEL}=${deps.run} && ` +
      `docker rm -fv $(docker ps -aq --filter label=${LABEL}=${deps.run}) ; ` +
      `docker network rm $(docker network ls -q --filter label=${LABEL}=${deps.run})\n`;
    if (existsSync(reportPath)) appendFileSync(reportPath, line);
    print(line);
  } finally {
    deps.cleanupTemp();
  }

  return exitCode;
}
