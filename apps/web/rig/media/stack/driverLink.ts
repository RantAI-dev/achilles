import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { ORDERS, REPORTS, type Answer, type Call, type CommandName, type Commands, type HttpAnswer, type Order, type Report } from '../driver/protocol.ts';
import { lineTail } from '../driver/tail.ts';
import type { WireCall, WireCommands, WireName } from '../wire/protocol.ts';

/** The host's end of the shared folder: writes orders, reads reports, and knows when the run is over. */
export function openDriverLink(folder: string) {
  const reports = lineTail(join(folder, REPORTS));
  const waiting = new Map<number, (answer: Answer) => void>();
  const up = new Set<string>();
  let lastId = 0;
  let end: (reason: Error) => void = () => {};
  /** Rejects when the run is over early. Everything the host waits for is raced against it. */
  const over = new Promise<never>((_, reject) => (end = reject));
  over.catch(() => {});

  const timer = setInterval(() => {
    for (const line of reports()) {
      const report = JSON.parse(line) as Report;
      if (report.type === 'answer') waiting.get(report.answer.id)?.(report.answer);
      else if (report.type === 'failed') end(new Error(report.reason));
      else up.add(report.type === 'page-up' ? `page of ${report.who}` : 'server');
    }
  }, 20);

  function limit<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms);
    });
    return Promise.race([work, late, over]).finally(() => clearTimeout(timeout));
  }

  async function order(make: (id: number) => Order, ms: number, what: string): Promise<unknown> {
    const id = ++lastId;
    const answered = new Promise<Answer>((done) => waiting.set(id, done));
    appendFileSync(join(folder, ORDERS), `${JSON.stringify(make(id))}\n`);
    const answer = await limit(answered, ms, what).finally(() => waiting.delete(id));
    if (!answer.ok) throw new Error(`${what}: ${answer.error}`);
    return answer.gives;
  }

  return {
    over,
    end: (reason: string) => end(new Error(reason)),
    pause: (ms: number) => Promise.race([new Promise<void>((done) => setTimeout(done, ms)), over]),
    async waitFor(what: 'server' | `page of ${string}`, ms: number) {
      let poll: ReturnType<typeof setInterval> | undefined;
      const seen = new Promise<void>((done) => {
        poll = setInterval(() => up.has(what) && done(), 20);
      });
      await limit(seen, ms, `the start of the ${what}`).finally(() => clearInterval(poll));
    },
    async tell<K extends CommandName>(who: string, name: K, needs: Commands[K]['needs'], ms = 20_000) {
      const make = (id: number): Order => ({ to: 'page', who, call: { id, do: name, with: needs } as Call });
      if (name === 'reload') up.delete(`page of ${who}`);
      return (await order(make, ms, `"${name}" for ${who}`)) as Commands[K]['gives'];
    },
    async wire<K extends WireName>(who: string, name: K, needs: WireCommands[K]['needs']) {
      const make = (id: number): Order => ({ to: 'wire', id, who, call: { do: name, with: needs } as WireCall });
      return (await order(make, 8000, `"${name}" for ${who}`)) as WireCommands[K]['gives'];
    },
    async post(path: string, token: string, body: unknown): Promise<HttpAnswer> {
      return (await order((id) => ({ to: 'server', id, path, token, body }), 8000, `the call ${path}`)) as HttpAnswer;
    },
    finish: () => order((id) => ({ to: 'driver', id, do: 'finish' }), 5000, 'the last write of the driver'),
    close: () => clearInterval(timer),
  };
}

export type DriverLink = ReturnType<typeof openDriverLink>;
