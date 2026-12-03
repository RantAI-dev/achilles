import { describe, expect, it } from 'bun:test';
import { readApiConfig } from '../config';

const HTTP_PAGE = { protocol: 'http:', host: 'localhost:5173' };
const HTTPS_PAGE = { protocol: 'https:', host: 'app.example.com' };

describe('readApiConfig', () => {
  it('defaults to demo with no hybrid, a same-origin api and a ws base from the page', () => {
    expect(readApiConfig({}, HTTP_PAGE)).toEqual({
      mode: 'demo',
      hybrid: false,
      apiBaseUrl: '',
      wsBaseUrl: 'ws://localhost:5173',
    });
  });

  it('treats an empty or blank mode as demo', () => {
    expect(readApiConfig({ VITE_API_MODE: '' }, HTTP_PAGE).mode).toBe('demo');
    expect(readApiConfig({ VITE_API_MODE: '  ' }, HTTP_PAGE).mode).toBe('demo');
    expect(readApiConfig({ VITE_API_MODE: 'demo' }, HTTP_PAGE).mode).toBe('demo');
  });

  it('reads api mode, trimming the value', () => {
    expect(readApiConfig({ VITE_API_MODE: ' api ' }, HTTP_PAGE).mode).toBe('api');
  });

  it('throws on any other mode, including another case', () => {
    expect(() => readApiConfig({ VITE_API_MODE: 'API' }, HTTP_PAGE)).toThrow(/VITE_API_MODE/);
    expect(() => readApiConfig({ VITE_API_MODE: 'server' }, HTTP_PAGE)).toThrow(/VITE_API_MODE/);
  });

  it('turns hybrid on only in api mode with "true"', () => {
    expect(readApiConfig({ VITE_API_MODE: 'api', VITE_HYBRID_DEMO: 'true' }, HTTP_PAGE).hybrid).toBe(true);
    expect(readApiConfig({ VITE_API_MODE: 'api', VITE_HYBRID_DEMO: ' true ' }, HTTP_PAGE).hybrid).toBe(true);
    expect(readApiConfig({ VITE_API_MODE: 'api', VITE_HYBRID_DEMO: 'false' }, HTTP_PAGE).hybrid).toBe(false);
    expect(readApiConfig({ VITE_API_MODE: 'api', VITE_HYBRID_DEMO: '' }, HTTP_PAGE).hybrid).toBe(false);
    expect(readApiConfig({ VITE_API_MODE: 'api' }, HTTP_PAGE).hybrid).toBe(false);
    expect(readApiConfig({ VITE_HYBRID_DEMO: 'true' }, HTTP_PAGE).hybrid).toBe(false);
  });

  it('throws on a hybrid flag that is not true or false, in either mode', () => {
    expect(() => readApiConfig({ VITE_API_MODE: 'api', VITE_HYBRID_DEMO: '1' }, HTTP_PAGE)).toThrow(/VITE_HYBRID_DEMO/);
    expect(() => readApiConfig({ VITE_API_MODE: 'api', VITE_HYBRID_DEMO: 'TRUE' }, HTTP_PAGE)).toThrow(/VITE_HYBRID_DEMO/);
    expect(() => readApiConfig({ VITE_HYBRID_DEMO: 'yes' }, HTTP_PAGE)).toThrow(/VITE_HYBRID_DEMO/);
  });

  it('strips trailing slashes from the api base and derives wss from https', () => {
    const config = readApiConfig(
      { VITE_API_MODE: 'api', VITE_API_BASE_URL: 'https://api.example.com//' },
      HTTP_PAGE
    );
    expect(config.apiBaseUrl).toBe('https://api.example.com');
    expect(config.wsBaseUrl).toBe('wss://api.example.com');
  });

  it('derives ws from an http api base, keeping its port and path', () => {
    const config = readApiConfig({ VITE_API_BASE_URL: 'http://127.0.0.1:8080/base/' }, HTTPS_PAGE);
    expect(config.wsBaseUrl).toBe('ws://127.0.0.1:8080/base');
  });

  it('derives the ws base from the page when the api base is empty', () => {
    expect(readApiConfig({ VITE_API_MODE: 'api' }, HTTPS_PAGE).wsBaseUrl).toBe('wss://app.example.com');
    expect(readApiConfig({ VITE_API_MODE: 'api' }, HTTP_PAGE).wsBaseUrl).toBe('ws://localhost:5173');
  });

  it('uses an explicit ws base without its trailing slash', () => {
    const config = readApiConfig(
      { VITE_API_BASE_URL: 'https://api.example.com', VITE_WS_BASE_URL: 'wss://rt.example.com/' },
      HTTP_PAGE
    );
    expect(config.wsBaseUrl).toBe('wss://rt.example.com');
  });
});
