import type { ToWorker, WorkerPort } from './protocol';
import { runWorkerProgram } from './workerProgram';

const port: WorkerPort = {
  post: (message) => self.postMessage(message),
  onMessage: (run) => {
    self.onmessage = (event: MessageEvent<ToWorker>) => run(event.data);
  },
};

// The engine is not part of the app yet, so until it is every calculation fails.
runWorkerProgram(port, () => Promise.reject(new Error('the calculation engine is not part of the app yet')));
