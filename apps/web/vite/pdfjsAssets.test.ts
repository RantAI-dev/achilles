// The decoder asset set the vite plugin copies under `pdfjs/`: the three wasm image
// decoders, every CMap, standard font and ICC profile — and never the scripting sandbox
// or the JS wasm fallbacks.
import { describe, expect, it } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { pdfjsAssetFiles } from './pdfjsAssets';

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

  it('never includes the scripting sandbox or the nowasm JS fallbacks', () => {
    expect(files.some((file) => file.includes('quickjs'))).toBe(false);
    expect(files.some((file) => file.endsWith('_nowasm_fallback.js'))).toBe(false);
    expect(files.some((file) => file.endsWith('.js'))).toBe(false);
  });
});
