/**
 * The driver of one stack. It runs with Bun in a container on the closed network, serves the page,
 * talks to every page over a WebSocket and writes what they report to `/out/events.ndjson`. It has
 * no Docker socket: containers and `tc` belong to the host, which writes orders in `/exchange`.
 */
import { appendFileSync, createWriteStream } from 'node:fs';
import type { RigEvent, StallEvent } from '../types.ts';
import type { OpenClients } from '../wire/clients.ts';
import { ORDERS, PORT, REPORTS, type Answer, type HttpAnswer, type Order, type PageMessage, type Report } from './protocol.ts';
import { redact } from './redact.ts';
import { silenceWatch } from './silence.ts';
import { lineTail } from './tail.ts';

/** Built by the host, because this container has no packages. */
const CLIENTS = '/wire/clients.js';

const people = (process.env.PEOPLE ?? '').split(',').filter(Boolean);
const events = createWriteStream('/out/events.ndjson', { flags: 'a' });
const pages = new Map<string, Bun.ServerWebSocket<string>>();
const waiting = new Map<number, string>();
const silence = silenceWatch();
const HTTP_MS = 5000;

const write = (event: RigEvent) => events.write(`${redact(JSON.stringify(event))}\n`);
const report = (line: Report) => appendFileSync(`/exchange/${REPORTS}`, `${redact(JSON.stringify(line))}\n`);
const answer = (given: Answer) => {
  if (waiting.delete(given.id)) report({ type: 'answer', answer: given });
};
/** An open call of a page that is gone gets no answer any more. */
const giveUp = (who: string, error: string) => {
  for (const [id, whose] of waiting) if (whose === who) answer({ id, ok: false, error });
};

function fail(reason: string): never {
  report({ type: 'failed', reason });
  events.end(() => process.exit(3));
  throw new Error(reason);
}

const HTML = { headers: { 'content-type': 'text/html; charset=utf-8' } };
/**
 * One person gets the page itself. Several share a browser, each in a frame with a page of its own, up to
 * four of them inside the window: the client pauses a video it can not see.
 */
function html(who: string): string {
  const names = who.split(',');
  const body =
    names.length === 1
      ? '<script src="/page.js"></script>'
      : names.map((name) => `<iframe src="/?who=${name}" allow="autoplay" style="border:0;width:640px;height:${names.length > 2 ? 420 : 480}px;vertical-align:top"></iframe>`).join('');
  return `<!doctype html><meta charset="utf-8"><title>${who}</title><body style="margin:0">${body}`;
}

async function serve(request: Request, server: Bun.Server<string>): Promise<Response | undefined> {
  const url = new URL(request.url);
  const who = url.searchParams.get('who') ?? '';
  const known = who !== '' && who.split(',').every((name) => people.includes(name));
  if (url.pathname === '/page' && known) {
    return server.upgrade(request, { data: who }) ? undefined : new Response('no socket', { status: 400 });
  }
  if (url.pathname === '/' && known) return new Response(html(who), HTML);
  if (/^\/[\w-]+\.js$/.test(url.pathname)) {
    const file = Bun.file(`/site${url.pathname}`);
    if (await file.exists()) return new Response(file, { headers: { 'content-type': 'text/javascript' } });
  }
  return new Response('not here', { status: 404 });
}

function hear(who: string, message: PageMessage) {
  silence.heard(who, Date.now());
  switch (message.type) {
    case 'hello':
      return report({ type: 'page-up', who, agent: message.agent });
    case 'events':
      message.events.forEach(write);
      return;
    case 'answer':
      return answer(message.answer);
    case 'alive':
      return;
  }
}

Bun.serve<string>({
  hostname: '0.0.0.0',
  port: PORT,
  fetch: serve,
  websocket: {
    maxPayloadLength: 4 * 1024 * 1024,
    open(socket) {
      const older = pages.get(socket.data);
      pages.set(socket.data, socket);
      if (!older) return;
      older.close(4000, 'a newer page took this name');
      giveUp(socket.data, `the page of ${socket.data} was replaced`);
    },
    message: (socket, text) => hear(socket.data, JSON.parse(String(text)) as PageMessage),
    close(socket) {
      if (pages.get(socket.data) !== socket) return;
      pages.delete(socket.data);
      giveUp(socket.data, `the page of ${socket.data} went away`);
    },
  },
});

/** A refusal is an answer too. Only a server that says nothing is an error. */
async function askServer({ id, path, token, body }: Extract<Order, { to: 'server' }>) {
  waiting.set(id, 'the server');
  try {
    const response = await fetch(new URL(path, process.env.SERVER), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(HTTP_MS),
    });
    const gives: HttpAnswer = { status: response.status, body: await response.json().catch(() => null) };
    answer({ id, ok: true, gives });
  } catch (error) {
    answer({ id, ok: false, error: String(error) });
  }
}

let clients: Promise<ReturnType<OpenClients>> | undefined;

async function askClient({ id, who, call }: Extract<Order, { to: 'wire' }>) {
  waiting.set(id, `${who} without a browser`);
  try {
    clients ??= (import(CLIENTS) as Promise<{ openClients: OpenClients }>).then((mod) =>
      mod.openClients(process.env.SERVER ?? '', write));
    answer({ id, ok: true, gives: await (await clients)(who, call) });
  } catch (error) {
    answer({ id, ok: false, error: String(error) });
  }
}

function obey(order: Order) {
  if (order.to === 'driver') {
    events.write('', () => report({ type: 'answer', answer: { id: order.id, ok: true, gives: null } }));
    return;
  }
  if (order.to === 'server') return void askServer(order);
  if (order.to === 'wire') return void askClient(order);
  const { who, call } = order;
  waiting.set(call.id, who);
  const page = pages.get(who);
  if (!page) return answer({ id: call.id, ok: false, error: `there is no page of ${who}` });
  if (call.do === 'reload') silence.reloading(who, Date.now());
  page.send(JSON.stringify(call));
}

const orders = lineTail(`/exchange/${ORDERS}`);
setInterval(() => {
  for (const line of orders()) obey(JSON.parse(line) as Order);
}, 20);

const TICK = 20;
let last = performance.now();
setInterval(() => {
  const now = performance.now();
  const ms = Math.round(now - last - TICK);
  last = now;
  if (ms < 50) return;
  const stall: StallEvent = { k: 'stall', t: Date.now(), who: 'driver', ms };
  events.write(`${JSON.stringify(stall)}\n`);
}, TICK);

setInterval(() => {
  const who = silence.silent(Date.now());
  if (who) fail(`the page of ${who} said nothing for too long`);
}, 250);

const began = Date.now();
while (true) {
  const up = await fetch(process.env.SERVER ?? '', { signal: AbortSignal.timeout(1000) }).then(
    () => true,
    () => false,
  );
  if (up) break;
  await new Promise((done) => setTimeout(done, 100));
}
report({ type: 'server-up', ms: Date.now() - began });
