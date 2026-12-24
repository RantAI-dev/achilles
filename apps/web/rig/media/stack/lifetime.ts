type TakeDown = (interrupted: boolean) => Promise<void>;

const open = new Set<TakeDown>();

/** A signal takes down every stack of this process, and only then ends it. */
async function endAll(code: number) {
  const results = await Promise.allSettled([...open].map((down) => down(true)));
  for (const result of results) if (result.status === 'rejected') console.error(String(result.reason));
  process.exit(code);
}

const SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  for (const [signal, code] of Object.entries(SIGNALS)) process.on(signal, () => void endAll(code));
  process.on('uncaughtException', (error) => {
    console.error(error);
    void endAll(1);
  });
}

/** Registers what takes a stack down. However often and from wherever it is asked, it runs once. */
export function keepUntilDown(takeDown: TakeDown) {
  listen();
  let going: Promise<void> | undefined;
  const down: TakeDown = (interrupted) => (going ??= takeDown(interrupted).finally(() => open.delete(down)));
  open.add(down);
  return { down: () => down(false) };
}
