import { describe, expect, test } from 'bun:test';
import { opusSamples } from '../containers';
import { parseAllowed, parseArgs, parseForbid, parseKeys, parseRange, UsageError } from '../inputs';
import { needles, searchText } from '../text';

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
      () => parseRange('5s..2s'),
      () => parseRange('1798113600000000..10s'),
    ]) {
      const message = refusal(run);
      expect(message === 'accepted' || message === 'another error').toBe(false);
      expect(message.includes(secret)).toBe(false);
    }
  });

  test('ranges and options', () => {
    expect(parseRange('2026-12-24T12:00:00Z..1798113605000000')).toEqual({ clock: 'log', from: 1798113600000000, to: 1798113605000000, text: '2026-12-24T12:00:00Z..1798113605000000' });
    const options = parseArgs(['--objects', 'o', '--forbid', 'f', '--out', 'r', '--clock-shift-ms', '250', '--expect-found', '0s..5s']);
    expect([options.clockShiftMs, options.expect.length, options.keys]).toEqual([250, 1, undefined]);
  });

  test('the length of an Opus packet from its first byte', () => {
    expect([0x78, 0xf8, 0x0b, 0x00].map((toc) => opusSamples(Uint8Array.of(toc, 3)))).toEqual([960, 960, 2880, 480]);
    expect(opusSamples(new Uint8Array())).toBe(0);
    expect(opusSamples(Uint8Array.of(0x1b, 63))).toBe(0);
  });
});
