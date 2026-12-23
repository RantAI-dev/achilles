import type { CalcClock } from './calcClient';
import type { CalcPort, FromWorker } from './protocol';

export const browserClock: CalcClock = {
  setTimeout: (run, ms) => window.setTimeout(run, ms),
  clearTimeout: (timer) => window.clearTimeout(timer),
};

export function startCalcWorker(): CalcPort {
  const worker = new Worker(new URL('./calcWorker.ts', import.meta.url), { type: 'module' });
  return {
    post: (message) => worker.postMessage(message),
    onMessage: (run) => {
      worker.onmessage = (event: MessageEvent<FromWorker>) => run(event.data);
    },
    onError: (run) => {
      worker.onerror = run;
      worker.onmessageerror = run;
    },
    terminate: () => worker.terminate(),
  };
}
