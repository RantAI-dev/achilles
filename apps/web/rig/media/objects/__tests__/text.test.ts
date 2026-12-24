import { describe, expect, test } from 'bun:test';
import { opusSamples } from '../containers';
import { parseAllowed, parseArgs, parseForbid, parseKeys, parseRange, UsageError } from '../inputs';
import { needles, readingsOfName, searchText, searchWords, sought, textsIn } from '../text';

const NAME = 'Zoë "Zed" Ng';
const ID = '019b5000-0000-7000-8000-0000000000cc';
const forms = (haystack: Uint8Array): string[] => searchText(haystack, needles([NAME, ID])).map((h) => `${h.line} ${h.form}`);
const around = (bytes: Uint8Array): Buffer => Buffer.concat([Buffer.from('xx'), bytes, Buffer.from('yy')]);

describe('forbidden strings', () => {
  test('are found in every written form, whatever the case', () => {
    expect(forms(around(Buffer.from(NAME)))).toEqual(['1 UTF-8']);
    expect(forms(around(Buffer.from(NAME, 'utf16le')))).toEqual(['1 UTF-16LE']);
    expect(forms(around(Buffer.from(NAME, 'utf16le').swap16()))).toContain('1 UTF-16BE');
    expect(forms(around(Buffer.from('Zoë \\"Zed\\" Ng')))).toEqual(['1 JSON']);
    expect(forms(around(Buffer.from('Zo\\u00EB \\"Zed\\" Ng')))).toEqual(['1 JSON ASCII']);
    expect(forms(around(Buffer.from(ID.toUpperCase())))).toContain('2 UTF-8');
    expect(forms(around(Buffer.from(ID.replaceAll('-', ''), 'hex')))).toEqual(['2 UUID bytes']);
    expect(forms(Buffer.from('Zoë Zed'))).toEqual([]);
  });
});

/** Which of the strings are seen in the bytes, by line. */
const lines = (strings: string[], haystack: Uint8Array): number[] => [...new Set(searchText(haystack, needles(strings)).map((h) => h.line))];
const sees = (string: string, written: Uint8Array | string): boolean => lines([string], around(Buffer.from(written))).length === 1;
const RAW = Buffer.from(ID.replaceAll('-', ''), 'hex');
const flipped = (from: number, to: number): number[] => [...RAW.subarray(from, to)].reverse();
const MIXED = Buffer.from([...flipped(0, 4), ...flipped(4, 6), ...flipped(6, 8), ...RAW.subarray(8)]);
const PLAIN = 'Cita Lestari';

describe('forbidden strings written in another way', () => {
  test('an id without hyphens, or as mixed-endian bytes', () => {
    expect(sees(ID, ID.replaceAll('-', ''))).toBe(true);
    expect(sees(ID, ID.replaceAll('-', '').toUpperCase())).toBe(true);
    expect(sees(ID, Buffer.from(ID.replaceAll('-', ''), 'utf16le'))).toBe(true);
    expect(sees(ID, MIXED)).toBe(true);
  });

  test('hex of text and of bytes', () => {
    expect(sees(PLAIN, Buffer.from(PLAIN).toString('hex'))).toBe(true);
    expect(sees(PLAIN, Buffer.from(PLAIN).toString('hex').toUpperCase())).toBe(true);
    expect(sees(ID, Buffer.from(ID).toString('hex'))).toBe(true);
    expect(sees(ID, MIXED.toString('hex'))).toBe(true);
  });

  test('base64 and base64url, wherever the string lies in what was encoded', () => {
    for (const data of [Buffer.from(PLAIN), Buffer.from(ID), RAW, MIXED, Buffer.from('Ana?>Putri~')]) {
      const string = data === RAW || data === MIXED ? ID : data.toString();
      for (const lead of [0, 1, 2, 3, 4]) {
        for (const tail of [0, 1, 2]) {
          const whole = Buffer.concat([Buffer.alloc(lead, 0x41), data, Buffer.alloc(tail, 0x7a)]);
          expect([lead, tail, sees(string, whole.toString('base64'))]).toEqual([lead, tail, true]);
          expect([lead, tail, sees(string, whole.toString('base64url'))]).toEqual([lead, tail, true]);
        }
      }
    }
    expect(sees(PLAIN, Buffer.from(PLAIN, 'utf16le').toString('base64'))).toBe(true);
  });

  test('percent and plus encoding', () => {
    expect(sees(PLAIN, 'Cita%20Lestari')).toBe(true);
    expect(sees(PLAIN, 'name=Cita+Lestari')).toBe(true);
    expect(sees("O'Brien (Ops) Zoë", 'O%27Brien+%28Ops%29+Zo%C3%AB')).toBe(true);
    expect(sees("O'Brien (Ops) Zoë", "O'Brien%20(Ops)%20Zo%c3%ab")).toBe(true);
    expect(sees(PLAIN, [...Buffer.from(PLAIN)].map((b) => `%${b.toString(16).padStart(2, '0')}`).join(''))).toBe(true);
  });

  test('either normal form, and any case', () => {
    const composed = 'Jos\u00e9 \u00c5str\u00f6m';
    const parts = composed.normalize('NFD');
    for (const [wanted, written] of [[composed, parts], [parts, composed]] as const) {
      expect(sees(wanted, written)).toBe(true);
      expect(sees(wanted, written.toUpperCase())).toBe(true);
      expect(sees(wanted, Buffer.from(written.toUpperCase(), 'utf16le'))).toBe(true);
      expect(sees(wanted, Buffer.from(written, 'utf16le').swap16())).toBe(true);
    }
    expect(sees('Jos\u00e9', 'JOS\u00c9')).toBe(true);
    expect(sees('Jos\u00e9', Buffer.from(JSON.stringify('JOS\u00c9').replace('\u00c9', '\\u00C9')))).toBe(true);
    expect(sees('Wei\u00df', 'WEISS')).toBe(true);
    expect(sees('Weiss', 'wei\u00df')).toBe(true);
    expect(sees('\u039f\u03b4\u03bf\u03c3', '\u039f\u0394\u039f\u03a3')).toBe(true);
    expect(sees('Jos\u00e9', 'Jose')).toBe(false);
  });

  test('a long name cut at 256 bytes, at a character border', () => {
    const long = 'Kartika '.repeat(40).trim();
    expect(sees(long, long.slice(0, 256))).toBe(true);
    expect(sees(long, long.slice(0, 255))).toBe(false);
    // Byte 256 would fall inside the two bytes of the last letter, so the writer stops before it.
    const accented = `a${'\u00e9'.repeat(200)}`;
    expect(sees(accented, `a${'\u00e9'.repeat(127)}`)).toBe(true);
  });

  test('is found across the pieces a large object is read in', () => {
    for (const at of [(1 << 20) - 4, (1 << 20) + 9000]) {
      const large = Buffer.alloc((1 << 20) + 10_000, 0x20);
      large.write('JOS\u00c9 PUTRI', at);
      expect(lines(['Jos\u00e9 Putri'], large)).toEqual([1]);
    }
  });
});

describe('forbidden strings of fewer than 4 characters', () => {
  const words = (string: string, text: string): number[] => searchWords(text, sought([PLAIN, string]));

  test('are sought as a whole word, in any case, and never in bytes', () => {
    expect(needles(['Eva', 'Evan']).every(({ line }) => line === 2)).toBe(true);
    for (const text of ['Eva', 'eva putri', 'Putri, EVA', 'egress/Putri_Eva.mp4', '"Eva"']) expect([text, words('Eva', text)]).toEqual([text, [2]]);
    for (const text of ['Evan', 'Medeva', 'Eva2', 'Ev\u00e1', 'Ev a']) expect([text, words('Eva', text)]).toEqual([text, []]);
    expect(words('Zo\u00eb', 'Zoe\u0308 Ng')).toEqual([2]);
    expect(words('A+(', 'an A+( here')).toEqual([2]);
  });

  test('also in an encoded name, and in each field of a record on its own', () => {
    expect(readingsOfName('Putri%20Eva%20.mp4').flatMap((name) => words('Eva', name))).toEqual([2]);
    expect(readingsOfName('100%.mp4')).toEqual(['100%.mp4']);
    expect(textsIn({ us: 5, people: [{ name: '\nEva' }], speakers: ['x'], none: null })).toEqual(['\nEva', 'x']);
  });
});

/** The message of the usage error, which must not repeat what a file held. */
function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof UsageError ? error.message : 'another error';
  }
  return 'accepted';
}

describe('what the scan is given', () => {
  test('a wrong call or file is refused without echoing it', () => {
    const secret = 'c2VjcmV0LWJ1dC10b28tc2hvcnQ=';
    const keys = (recording: object) => () => parseKeys(JSON.stringify({ recordings: { [ID]: recording } }));
    for (const run of [
      keys({ masterKey: secret, keySalt: secret }),
      keys({ masterKey: '0'.repeat(64), keySalt: '0'.repeat(64), rows: [{ fence: 1 }] }),
      () => parseKeys(`{"recordings": ${secret}`),
      () => parseForbid('\n'),
      () => parseForbid('ab\n'),
      () => parseAllowed(JSON.stringify({ [ID]: [{ identity: ID }] })),
      () => parseArgs(['--objects', 'a', '--out', 'b']),
      () => parseArgs(['--objects']),
      () => parseArgs(['--secret', secret]),
      () => parseArgs(['--objects', 'o', '--forbid', 'f', '--out', 'r', '--times-not-judged', '--allowed', secret]),
      () => parseRange('5s..2s'),
      () => parseRange('1798113600000000..10s'),
    ]) {
      const message = refusal(run);
      expect(message === 'accepted' || message === 'another error').toBe(false);
      expect(message.includes(secret)).toBe(false);
    }
  });

  test('the list of strings may be empty only when that is asked for', () => {
    expect(parseForbid('\n', true)).toEqual([]);
    expect(refusal(() => parseForbid('ab', true))).toContain('shorter than 3');
  });

  test('ranges and options', () => {
    expect(parseRange('2026-12-24T12:00:00Z..1798113605000000')).toEqual({ clock: 'log', from: 1798113600000000, to: 1798113605000000, text: '2026-12-24T12:00:00Z..1798113605000000' });
    const options = parseArgs(['--objects', 'o', '--forbid', 'f', '--out', 'r', '--clock-shift-ms', '250', '--expect-found', '0s..5s']);
    expect([options.clockShiftMs, options.expect.length, options.keys, options.allowLoss, options.timesNotJudged]).toEqual([250, 1, undefined, false, false]);
    expect(parseArgs(['--objects', 'o', '--allow-loss', '--forbid', 'f', '--out', 'r']).allowLoss).toBe(true);
    expect(parseArgs(['--objects', 'o', '--times-not-judged', '--forbid', 'f', '--out', 'r']).timesNotJudged).toBe(true);
  });

  test('the length of an Opus packet from its first byte', () => {
    expect([0x78, 0xf8, 0x0b, 0x00].map((toc) => opusSamples(Uint8Array.of(toc, 3)))).toEqual([960, 960, 2880, 480]);
    expect(opusSamples(new Uint8Array())).toBe(0);
    expect(opusSamples(Uint8Array.of(0x1b, 63))).toBe(0);
  });
});
