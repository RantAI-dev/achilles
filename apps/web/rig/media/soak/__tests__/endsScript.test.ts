// The recorder script itself, fed with made packets through its file mode. It needs perl and no raw socket.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEndedLog } from '../endedByServer.ts';

const SCRIPT = join(import.meta.dir, '..', 'ends.pl');
const PORT = 7880;
const AT = 1_700_000_000_000;
const CLIENT_SEQ = 0xffff_ffa0; // close to the wrap, so that the numbers go over it
const SERVER_SEQ = 5000;
const SYN = 0x02;
const ACK = 0x10;
const SYN_ACK = SYN | ACK;
const RST = 0x04;

const bytes = (data: string | Buffer) => (typeof data === 'string' ? Buffer.from(data, 'latin1') : data);

function packet(up: boolean, port: number, seq: number, flags: number, data: string | Buffer = ''): Buffer {
  const body = bytes(data);
  const head = Buffer.alloc(54);
  head.writeUInt16BE(0x800, 12);
  head[14] = 0x45;
  head.writeUInt16BE(40 + body.length, 16);
  head[23] = 6;
  head.set([10, 0, 0, up ? 2 : 1], 26);
  head.set([10, 0, 0, up ? 1 : 2], 30);
  head.writeUInt16BE(up ? port : PORT, 34);
  head.writeUInt16BE(up ? PORT : port, 36);
  head.writeUInt32BE(seq >>> 0, 38);
  head[46] = 0x50;
  head[47] = flags;
  return Buffer.concat([head, body]);
}

function packet6(dstPort: number): Buffer {
  const out = Buffer.alloc(74);
  out.writeUInt16BE(0x86dd, 12);
  out[14] = 0x60;
  out[20] = 6;
  out.writeUInt16BE(50000, 54);
  out.writeUInt16BE(dstPort, 56);
  return out;
}

/** A WebSocket frame. A client masks what it sends. */
function frame(op: number, payload: string | Buffer, masked = false): Buffer {
  const body = Buffer.from(bytes(payload));
  const long = body.length >= 65536;
  const mid = !long && body.length >= 126;
  const head = Buffer.alloc(2 + (long ? 8 : mid ? 2 : 0));
  head[0] = 0x80 | op;
  head[1] = (masked ? 0x80 : 0) | (long ? 127 : mid ? 126 : body.length);
  if (long) head.writeBigUInt64BE(BigInt(body.length), 2);
  if (mid) head.writeUInt16BE(body.length, 2);
  if (!masked) return Buffer.concat([head, body]);
  const mask = Buffer.from([7, 11, 13, 17]);
  for (let i = 0; i < body.length; i++) body[i] = body[i]! ^ mask[i % 4]!;
  return Buffer.concat([head, mask, body]);
}

const close = (code: number, masked = false) => frame(8, Buffer.from([code >> 8, code & 255]), masked);
const leave = frame(2, 'B-leave', true);

const REQUEST = 'GET /rtc?access_token=SECRETTOKEN HTTP/1.1\r\nHost: server\r\nUpgrade: websocket\r\n\r\n';
const ANSWER = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n';

/** One connection. Each side counts its own bytes; `at` is where in its stream a segment begins. */
function conn(port: number) {
  const open = [packet(true, port, CLIENT_SEQ, SYN), packet(false, port, SERVER_SEQ, SYN_ACK)];
  const up = (at: number, data: string | Buffer, flags = ACK) => packet(true, port, CLIENT_SEQ + 1 + at, flags, data);
  const down = (at: number, data: string | Buffer, flags = ACK) => packet(false, port, SERVER_SEQ + 1 + at, flags, data);
  const upgraded = [...open, up(0, REQUEST), down(0, ANSWER)];
  return { open, up, down, upgraded, c: REQUEST.length, s: ANSWER.length };
}

/** `piece` of a stream that begins at `base`, from byte `from` to byte `to`. */
const cut = (send: (at: number, data: Buffer) => Buffer, base: number, stream: Buffer, from: number, to = stream.length) =>
  send(base + from, stream.subarray(from, to));

function record(packets: readonly (Buffer | { at: number })[], run: string | null = 'mrig-test') {
  const dir = mkdtempSync(join(tmpdir(), 'soak-recorder-'));
  try {
    let at = AT - 1;
    const file = join(dir, 'frames');
    writeFileSync(file, Buffer.concat(packets.map((p) => {
      const data = Buffer.isBuffer(p) ? p : Buffer.alloc(0);
      at = Buffer.isBuffer(p) ? at + 1 : AT + p.at;
      const head = Buffer.alloc(12);
      head.writeBigUInt64BE(BigInt(at), 0);
      head.writeUInt32BE(data.length, 8);
      return Buffer.concat([head, data]);
    })));
    const done = Bun.spawnSync(['perl', SCRIPT, String(PORT), run ?? '', file]);
    const out = done.stdout.toString();
    expect(done.stderr.toString()).toBe('');
    expect(done.exitCode).toBe(0);
    const read = parseEndedLog(out);
    expect(read.badLines).toBe(0);
    return { out, read, endOf: (port: number) => read.ends.filter((e) => e.port === port) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the answer to the upgrade', () => {
  test('is read whole wherever it is cut, with the first frame behind it', () => {
    const stream = Buffer.concat([bytes(ANSWER), close(1009)]);
    const packets: Buffer[] = [];
    const ports: number[] = [];
    for (let at = 1; at < stream.length; at++) {
      const port = 20_000 + at;
      const k = conn(port);
      ports.push(port);
      packets.push(...k.open, k.up(0, REQUEST), cut(k.down, 0, stream, 0, at), cut(k.down, 0, stream, at));
    }
    // One byte at a time.
    const one = conn(30_000);
    packets.push(...one.open, one.up(0, REQUEST), ...[...stream].map((_, i) => cut(one.down, 0, stream, i, i + 1)));
    const got = record(packets);
    for (const port of [...ports, 30_000]) {
      expect(got.endOf(port).map((e) => [e.websocket, e.by, e.how, e.code])).toEqual([[true, 'server', 'close', 1009]]);
    }
  });

  test('is no upgrade when it is another answer or longer than 16 KB', () => {
    const plain = conn(20_001);
    const body = 'HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nokok';
    const long = conn(20_002);
    const wide = bytes(`HTTP/1.1 101 Switching Protocols\r\nX: ${'x'.repeat(17_000)}\r\n\r\n`);
    const got = record([
      ...plain.open, plain.up(0, REQUEST), plain.down(0, body), plain.down(body.length, '', 0x11),
      ...long.open, long.up(0, REQUEST), cut(long.down, 0, wide, 0, 9000), cut(long.down, 0, wide, 9000),
      long.down(wide.length, '', 0x11),
    ]);
    expect(got.endOf(20_001).map((e) => e.websocket)).toEqual([false]);
    expect(got.endOf(20_002).map((e) => e.websocket)).toEqual([false]);
  });

  test('is found on a connection that had another answer first', () => {
    const k = conn(20_003);
    const body = 'HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\n';
    const got = record([
      ...k.open, k.up(0, REQUEST), k.down(0, body), k.down(body.length, 'okok'), k.down(body.length + 4, ANSWER),
      k.down(body.length + 4 + ANSWER.length, close(1000)),
    ]);
    expect(got.endOf(20_003).map((e) => [e.websocket, e.code])).toEqual([[true, 1000]]);
  });
});

describe('segments out of order', () => {
  const stream = Buffer.concat([frame(2, 'x'.repeat(30)), close(1009)]);

  test('a resend that overlaps gives the bytes not yet seen', () => {
    const k = conn(20_010);
    const got = record([...k.upgraded, cut(k.down, k.s, stream, 0, 10), cut(k.down, k.s, stream, 5)]);
    expect(got.endOf(20_010).map((e) => [e.how, e.code])).toEqual([['close', 1009]]);
  });

  test('early segments that overlap give each byte once', () => {
    const k = conn(20_011);
    const got = record([
      ...k.upgraded,
      cut(k.down, k.s, stream, 20),
      cut(k.down, k.s, stream, 10, 25),
      cut(k.down, k.s, stream, 0, 12),
    ]);
    expect(got.endOf(20_011).map((e) => [e.how, e.code])).toEqual([['close', 1009]]);
  });

  test('a first segment that comes too early waits, on both sides', () => {
    const first = frame(2, 'first', true);
    const k = conn(20_012);
    const got = record([
      ...k.open,
      // The request of the client, its second half first. Then the answer, the first frame behind it first.
      cut(k.up, 0, bytes(REQUEST), 10),
      cut(k.up, 0, bytes(REQUEST), 0, 10),
      k.down(k.s, close(1000).subarray(0, 2)),
      k.down(0, ANSWER),
      k.up(k.c + first.length, leave),
      k.up(k.c, first),
      k.down(k.s + 2, close(1000).subarray(2)),
    ]);
    expect(got.endOf(20_012).map((e) => [e.websocket, e.by, e.code, e.saidItLeaves])).toEqual([[true, 'server', 1000, true]]);
  });

  test('a request that was never seen puts what the client sends after it too early', () => {
    const k = conn(20_014);
    const got = record([...k.open, k.down(0, ANSWER), k.up(k.c, leave), k.down(k.s, close(1000))]);
    expect(got.endOf(20_014).map((e) => e.saidItLeaves)).toEqual([null]);
  });

  test('a first frame that never came leaves the leaving unknown', () => {
    const k = conn(20_013);
    const got = record([...k.upgraded, k.up(k.c + 10, leave), k.down(k.s, close(1000))]);
    expect(got.endOf(20_013).map((e) => e.saidItLeaves)).toEqual([null]);
  });
});

describe('what stays as it was', () => {
  test('a close cut into two segments', () => {
    const k = conn(20_020);
    const c = close(1011);
    const got = record([...k.upgraded, cut(k.down, k.s, c, 0, 3), cut(k.down, k.s, c, 3)]);
    expect(got.endOf(20_020).map((e) => [e.by, e.how, e.code])).toEqual([['server', 'close', 1011]]);
  });

  test('exact resends count once', () => {
    const k = conn(20_021);
    const text = frame(1, 'y'.repeat(40));
    const got = record([...k.upgraded, k.down(k.s, text), k.down(k.s, text), k.down(k.s + text.length, close(1001))]);
    expect(got.endOf(20_021).map((e) => e.code)).toEqual([1001]);
  });

  test('a close and then a reset is one end, by the close', () => {
    const k = conn(20_022);
    const got = record([...k.upgraded, k.down(k.s, close(1000)), k.up(k.c, '', RST), k.down(k.s + 4, '', RST)]);
    expect(got.endOf(20_022).map((e) => [e.by, e.how])).toEqual([['server', 'close']]);
    expect(got.read.notSeen).toEqual([]);
  });

  test('a frame of 65,536 bytes is stepped over', () => {
    const k = conn(20_023);
    const stream = Buffer.concat([frame(2, Buffer.alloc(65_536, 0x88)), close(1012)]);
    const pieces: Buffer[] = [];
    for (let at = 0; at < stream.length; at += 30_000) pieces.push(cut(k.down, k.s, stream, at, at + 30_000));
    const got = record([...k.upgraded, ...pieces]);
    expect(got.endOf(20_023).map((e) => [e.how, e.code])).toEqual([['close', 1012]]);
  });
});

describe('lines of the recorder', () => {
  test('a reset with no known start is told once, and not after an end', () => {
    const got = record([packet(true, 20_030, 1, RST), packet(true, 20_030, 1, RST), packet(false, 20_031, 1, RST | ACK)]);
    expect(got.read.notSeen.map((l) => [l.kind, l.port])).toEqual([['start-not-seen', 20_030], ['start-not-seen', 20_031]]);
  });

  test('a packet of the port over IPv6 counts as missed, and another does not', () => {
    const got = record([packet6(PORT), packet6(PORT), packet6(443), { at: 11_000 }, { at: 12_000 }]);
    expect(got.read.missed.map((m) => [m.from, m.t, m.packets])).toEqual([[AT, AT + 11_000, 2]]);
    expect(got.read.ends).toEqual([]);
  });

  test('names its run, and says of an open connection whether it is a WebSocket', () => {
    const ws = conn(20_040);
    const not = conn(20_041);
    const got = record([...ws.upgraded, ...not.open, not.up(0, REQUEST)]);
    expect(got.out).toContain(`{"kind":"listening","t":${AT},"run":"mrig-test"}`);
    expect(got.read.open.map((l) => [l.port, l.websocket])).toEqual([[20_040, true], [20_041, false]]);
    expect(record([], null).out).toContain(`{"kind":"listening","t":0}`);
    expect(record([], 'a"b').out).not.toContain('"run"');
  });

  test('never prints a request line or a payload', () => {
    const k = conn(20_050);
    const got = record([
      ...k.upgraded,
      k.up(k.c, frame(1, 'PAYLOADSECRET', true)),
      k.down(k.s, frame(1, 'PAYLOADSECRET')),
      k.up(k.c + 19, close(1000, true)),
      packet(true, 20_051, 9, ACK, REQUEST),
    ]);
    expect(got.read.ends).toHaveLength(1);
    expect(got.out).not.toMatch(/SECRET|GET|rtc|HTTP|leave/);
  });
});
