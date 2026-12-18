// The decoder asset set the vite plugin copies under `pdfjs/`: the three wasm image
// decoders, every CMap, standard font and ICC profile — and never the scripting sandbox
// or the JS wasm fallbacks.
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pdfjsAssetFiles, pdfjsAssets } from './pdfjsAssets';

const pdfjsRoot = fileURLToPath(new URL('../node_modules/pdfjs-dist/', import.meta.url));

describe('pdfjsAssetFiles', () => {
  const files = pdfjsAssetFiles(pdfjsRoot);

  it('includes the three wasm decoders', () => {
    expect(files).toContain('wasm/openjpeg.wasm');
    expect(files).toContain('wasm/jbig2.wasm');
    expect(files).toContain('wasm/qcms_bg.wasm');
  });

  it('includes every CMap, standard font and ICC profile', () => {
    const inDir = (dir: string) => files.filter((file) => file.startsWith(`${dir}/`));
    expect(inDir('cmaps').length).toBeGreaterThan(100);
    expect(inDir('cmaps').some((file) => file.endsWith('.bcmap'))).toBe(true);
    expect(inDir('standard_fonts')).toContain('standard_fonts/FoxitSerif.pfb');
    expect(inDir('standard_fonts')).toContain('standard_fonts/LiberationSans-Regular.ttf');
    expect(inDir('iccs')).toContain('iccs/CGATS001Compat-v2-micro.icc');
  });

  it('includes every wasm LICENSE_* file', () => {
    const wasmPrefix = `${'wasm'}/`;
    const expected = fs
      .readdirSync(path.join(pdfjsRoot, 'wasm'))
      .filter((name) => name.startsWith('LICENSE_'))
      .sort();
    expect(expected.length).toBeGreaterThan(0);
    for (const name of expected) {
      expect(files).toContain(`${wasmPrefix}${name}`);
    }
  });

  it('never includes the scripting sandbox or the nowasm JS fallbacks', () => {
    expect(files.some((file) => file.includes('quickjs'))).toBe(false);
    expect(files.some((file) => file.endsWith('_nowasm_fallback.js'))).toBe(false);
    expect(files.some((file) => file.endsWith('.js'))).toBe(false);
  });
});

type Middleware = (
  req: { url?: string },
  res: { setHeader: (name: string, value: string) => void; end: (body?: Buffer) => void },
  next: () => void
) => void;

function devMiddleware(): Middleware {
  const configureServer = pdfjsAssets(pdfjsRoot).configureServer as unknown as (
    server: { middlewares: { use: (fn: Middleware) => void } }
  ) => void;
  const holder: { fn: Middleware | null } = { fn: null };
  configureServer({
    middlewares: {
      use: (fn) => {
        holder.fn = fn;
      },
    },
  });
  if (holder.fn === null) throw new Error('no middleware registered');
  return holder.fn;
}

function fakeRes() {
  const headers = new Map<string, string>();
  let body: Buffer | null = null;
  return {
    headers,
    body: () => body,
    setHeader: (name: string, value: string) => {
      headers.set(name, value);
    },
    end: (chunk?: Buffer) => {
      body = chunk ?? Buffer.alloc(0);
    },
  };
}

describe('pdfjsAssets dev middleware', () => {
  it('passes a malformed percent escape to next instead of throwing', () => {
    const middleware = devMiddleware();
    const res = fakeRes();
    let nextCalls = 0;
    expect(() =>
      middleware({ url: '/pdfjs/%E0%A4%A' }, res, () => {
        nextCalls += 1;
      })
    ).not.toThrow();
    expect(nextCalls).toBe(1);
    expect(res.body()).toBeNull();
  });

  it('passes paths outside the allowlist to next and serves nothing', () => {
    const middleware = devMiddleware();
    for (const url of ['/pdfjs/wasm/quickjs-eval.js', '/pdfjs/wasm/openjpeg_nowasm_fallback.js', '/pdfjs/%2e%2e/package.json']) {
      const res = fakeRes();
      let nextCalls = 0;
      middleware({ url }, res, () => {
        nextCalls += 1;
      });
      expect(nextCalls).toBe(1);
      expect(res.body()).toBeNull();
      expect(res.headers.size).toBe(0);
    }
  });

  it('still serves an allowed asset', () => {
    const middleware = devMiddleware();
    const res = fakeRes();
    let nextCalls = 0;
    middleware({ url: '/pdfjs/wasm/openjpeg.wasm' }, res, () => {
      nextCalls += 1;
    });
    expect(nextCalls).toBe(0);
    expect(res.headers.get('Content-Type')).toBe('application/wasm');
    expect(res.body()?.length).toBeGreaterThan(0);
  });
});
