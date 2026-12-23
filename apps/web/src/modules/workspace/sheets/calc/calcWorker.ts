import { loadCalcEngine } from './engine';
import type { ToWorker, WorkerPort } from './protocol';
import { runWorkerProgram } from './workerProgram';

const port: WorkerPort = {
  post: (message) => self.postMessage(message),
  onMessage: (run) => {
    self.onmessage = (event: MessageEvent<ToWorker>) => run(event.data);
  },
};

runWorkerProgram(port, loadCalcEngine);
