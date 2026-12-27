import { describe, expect, test } from 'bun:test';
import { redact } from '../redact.ts';

// Made up, in the shape of a signed token: a signature of 43 characters.
const HEAD = 'eyJhbGciOiJIUzI1NiJ9';
const BODY = 'eyJpc3MiOiJyaWciLCJzdWIiOiJhbmEifQ';
const SIGN = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
const TOKEN = `${HEAD}.${BODY}.${SIGN}`;
const STAMP = '2026-12-26T10:14:56.850685070Z ';

describe('redact', () => {
  test('cuts a token whose dots are percent-encoded', () => {
    expect(redact(`x ${HEAD}%2E${BODY}%2e${SIGN} y`)).toBe('x <token> y');
  });

  test.each([
    ['in the header', 9],
    ['before the first dot', HEAD.length],
    ['after the first dot', HEAD.length + 1],
    ['in the payload', HEAD.length + 9],
    ['before the signature', HEAD.length + BODY.length + 2],
    ['in the signature', TOKEN.length - 20],
    ['before the last character', TOKEN.length - 1],
  ])('cuts a token with a line break %s, with and without the time stamp of docker', (_label, at) => {
    for (const gap of ['\n', '\r\n', `\n${STAMP}`]) {
      expect(redact(`${STAMP}x ${TOKEN.slice(0, at)}${gap}${TOKEN.slice(at)} y`)).toBe(`${STAMP}x <token> y`);
    }
  });

  test('cuts a token that is broken into many lines', () => {
    const lines = TOKEN.match(/.{1,7}/g)!.join(`\n${STAMP}`);
    expect(redact(`x ${lines} y`)).toBe('x <token> y');
  });

  test.each([
    ['GET /rtc?access_token=plainvalue&v=2', 'GET /rtc?access_token=<token>&v=2'],
    ['/rtc/v1?join_request=H4sIAAAA%2B_-AAA%3D%3D', '/rtc/v1?join_request=<token>'],
    ['ws://10.0.0.1:7880/rtc?v=2&token=abc.def#top', 'ws://10.0.0.1:7880/rtc?v=2&token=<token>#top'],
    ['query access_token=abc join_request=def', 'query access_token=<token> join_request=<token>'],
    ['{"url":"/rtc?access_token=abc"}', '{"url":"/rtc?access_token=<token>"}'],
    ['Authorization: Bearer opaque-key', 'Authorization: Bearer <token>'],
    ['authorization: c29tZTprZXk=', 'authorization: <token>'],
    ['{"Authorization":"Basic c29tZTprZXk="}', '{"Authorization":"Basic <token>"}'],
    ['map[Authorization:[Bearer k3y]]', 'map[Authorization:[Bearer <token>]]'],
    ['/twirp?authorization=k3y&v=1', '/twirp?authorization=<token>&v=1'],
    [`Authorization: Bearer ${TOKEN}`, 'Authorization: Bearer <token>'],
    [`?access_token=${TOKEN}&v=2`, '?access_token=<token>&v=2'],
  ])('cuts the value in %s', (from, to) => {
    expect(redact(from)).toBe(to);
  });

  test.each([
    'token=5 of 7 are left',
    'the access_token was refused, authorization failed for this request',
    'no join_request was sent; a tokenizer=fast option',
    'eyJust.words\nand more words.here',
    `${STAMP}eyJ starts it\n${STAMP}and. this. goes on`,
  ])('leaves ordinary text: %s', (text) => {
    expect(redact(text)).toBe(text);
  });

  test('does not take the next line along behind a whole token', () => {
    expect(redact(`${TOKEN}\n${STAMP}next line\n${TOKEN}\nlast`)).toBe(`<token>\n${STAMP}next line\n<token>\nlast`);
  });
});
