const ANSWER_TIMEOUT_MS = 10_000;

/** One request to the server. After ten seconds it is aborted and counts as failed, and a later answer is dropped. */
export async function withAnswerTimeout<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('No answer in time'));
    }, ANSWER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([request(controller.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}
