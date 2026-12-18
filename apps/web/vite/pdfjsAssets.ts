import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

// pdf.js decodes JPX/JBIG2 scans, ICC colour and non-embedded CJK text from data files it
// fetches at runtime (wasmUrl, cMapUrl, standardFontDataUrl, iccUrl). Those URLs are
// same-origin `pdfjs/…` paths: this plugin copies exactly the decoder set into the build
// and serves the same set in dev. The scripting sandbox (`quickjs-eval.*`) and the
// `*_nowasm_fallback.js` modules are never emitted, so a decoder can only ever load
// same-origin code and data.
const WASM_FILES = ['openjpeg.wasm', 'jbig2.wasm', 'qcms_bg.wasm'];
const ASSET_DIRS = ['cmaps', 'standard_fonts', 'iccs'];

const CONTENT_TYPES: Record<string, string> = {
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.icc': 'application/octet-stream',
};

/** The files under `pdfjs/` relative to the pdfjs-dist root: the three decoders, their `LICENSE_*` files and every asset dir file. */
export function pdfjsAssetFiles(pdfjsRoot: string): string[] {
  const files = WASM_FILES.map((name) => `wasm/${name}`);
  for (const name of fs.readdirSync(path.join(pdfjsRoot, 'wasm')).sort()) {
    if (name.startsWith('LICENSE_') && fs.statSync(path.join(pdfjsRoot, 'wasm', name)).isFile()) files.push(`wasm/${name}`);
  }
  for (const dir of ASSET_DIRS) {
    const names = fs.readdirSync(path.join(pdfjsRoot, dir)).sort();
    for (const name of names) {
      if (fs.statSync(path.join(pdfjsRoot, dir, name)).isFile()) files.push(`${dir}/${name}`);
    }
  }
  return files;
}

/** Emits the decoder set under `dist/pdfjs/` at build time and serves it in dev. */
export function pdfjsAssets(pdfjsRoot: string): Plugin {
  const files = pdfjsAssetFiles(pdfjsRoot);
  const allowed = new Set(files);
  return {
    name: 'achilles-pdfjs-assets',
    generateBundle() {
      for (const rel of files) {
        this.emitFile({ type: 'asset', fileName: `pdfjs/${rel}`, source: fs.readFileSync(path.join(pdfjsRoot, rel)) });
      }
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const urlPath = (req.url ?? '').split('?')[0] ?? '';
        const marker = '/pdfjs/';
        const at = urlPath.indexOf(marker);
        if (at < 0) return next();
        let rel: string;
        try {
          rel = decodeURIComponent(urlPath.slice(at + marker.length));
        } catch {
          return next();
        }
        if (!allowed.has(rel)) return next();
        const body = fs.readFileSync(path.join(pdfjsRoot, rel));
        res.setHeader('Content-Type', CONTENT_TYPES[path.extname(rel)] ?? 'application/octet-stream');
        res.setHeader('Content-Length', String(body.length));
        res.end(body);
      });
    },
  };
}

/** The plugin over this app's installed pdfjs-dist assets. */
export function pdfjsAssetsPlugin(): Plugin {
  const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  return pdfjsAssets(path.join(webRoot, 'node_modules', 'pdfjs-dist'));
}
