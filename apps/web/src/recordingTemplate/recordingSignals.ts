// Egress starts and ends the recording on these two console lines (Egress loads the page and waits
// for START_RECORDING). Each line is logged at most once.
export const START_RECORDING = 'START_RECORDING';
export const END_RECORDING = 'END_RECORDING';

export interface RecordingSignals {
  start(): void;
  end(): void;
}

export function createRecordingSignals(log: (line: string) => void): RecordingSignals {
  let started = false;
  let ended = false;
  return {
    start() {
      if (started || ended) return;
      started = true;
      log(START_RECORDING);
    },
    end() {
      if (ended) return;
      ended = true;
      log(END_RECORDING);
    },
  };
}

/**
 * Resolves once a frame has been painted. The callback of the first animation frame runs before that
 * frame is painted, so the second one runs after it.
 */
export function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}
