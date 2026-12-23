import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { readApiMode, readHybridFlag } from './src/api/config';
import { pdfjsAssetsPlugin } from './vite/pdfjsAssets';

const root = path.dirname(fileURLToPath(import.meta.url));

/**
 * Keeps the demo door out of an api-only build (docs/cutover.md): every import of
 * src/api/demoRuntime.ts resolves to src/api/noDemoRuntime.ts, and the build fails if any module
 * under src/demo/ or src/data/seedData.ts still ends up in a chunk.
 */
function demoBoundary(includeDemo: boolean): Plugin {
  const demoRuntime = path.join(root, 'src/api/demoRuntime.ts');
  const noDemoRuntime = path.join(root, 'src/api/noDemoRuntime.ts');
  const demoDir = path.join(root, 'src/demo') + path.sep;
  const seedData = path.join(root, 'src/data/seedData.ts');
  return {
      name: 'achilles-demo-boundary',
      enforce: 'pre',
      async resolveId(source, importer, options) {
        if (includeDemo || !importer) return null;
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        return resolved?.id === demoRuntime ? noDemoRuntime : null;
      },
      generateBundle(_options, bundle) {
        if (includeDemo) return;
        for (const output of Object.values(bundle)) {
          if (output.type !== 'chunk') continue;
          for (const id of Object.keys(output.modules)) {
            const file = id.split('?')[0];
            if (file.startsWith(demoDir) || file === seedData) {
              this.error(`${path.relative(root, file)} is demo code and must not reach an api-only build.`);
            }
          }
        }
      },
    };
  }

  export default defineConfig(({ mode }) => {
    // Values already in process.env win over .env files, as everywhere in Vite.
    const env = loadEnv(mode, root, 'VITE_');
    // Read both first, so a bad value fails every build, demo builds included.
  const apiMode = readApiMode(env.VITE_API_MODE);
  const hybridFlag = readHybridFlag(env.VITE_HYBRID_DEMO);
  const includeDemo = apiMode === 'demo' || hybridFlag;
    return {
    plugins: [demoBoundary(includeDemo), react(), tailwindcss(), pdfjsAssetsPlugin()],
    // `@/` mirrors the tsconfig path so components added by the shadcn CLI resolve.
    resolve: { alias: { '@': path.join(root, 'src') } },
    // The calculation worker loads its WebAssembly lazily, which splits it; the default format cannot.
    worker: { format: 'es' },
    server: {
      // Egress runs in Docker and fetches the recording template from the host, which sends this Host header.
      allowedHosts: ['host.docker.internal'],
      proxy: {
        '/v1': {
          target: 'http://localhost:8080',
          ws: true,
          changeOrigin: false,
        },
        // LiveKit signalling from docker-compose.yml: /rtc and /rtc/* only, as Caddy routes it on
        // staging. A plain '/rtc' key would be a prefix and also catch paths such as /rtcx.
        '^/rtc(?:[/?]|$)': {
          target: 'http://localhost:7880',
          ws: true,
          changeOrigin: false,
        },
      },
    },
    build: {
      chunkSizeWarningLimit: 600,
      rollupOptions: {
        // Two pages: the app, and the recording template that Egress loads. Without the second input the
        // build emits only index.html. Absolute paths, so the build does not depend on the working directory.
        input: {
          main: path.join(root, 'index.html'),
          recordingTemplate: path.join(root, 'recording-template.html'),
        },
        output: {
          manualChunks(id) {
            // Own chunks for Vite's preload runtime and the LiveKit loader, so the recording template
            // page does not preload whichever large shared chunk Rollup would put them in (mermaid).
            if (id.includes('vite/preload-helper') || id.includes('vite/modulepreload-polyfill')) {
              return 'vite-runtime';
            }
            if (id.includes('/src/api/media/')) return 'media';
            if (!id.includes('node_modules')) return;
            if (
              id.includes('/node_modules/react/') ||
              id.includes('/node_modules/react-dom/') ||
              id.includes('/node_modules/scheduler/')
            ) {
              return 'react-vendor';
            }
            if (id.includes('/node_modules/@base-ui/react/')) {
              return 'base-ui';
            }
            if (
              id.includes('/node_modules/motion/') ||
              id.includes('/node_modules/framer-motion/')
            ) {
              return 'motion';
            }
            if (
              id.includes('/node_modules/react-day-picker/') ||
              id.includes('/node_modules/date-fns/')
            ) {
              return 'day-picker';
            }
            if (id.includes('/node_modules/mermaid/')) {
              return 'mermaid';
            }
            if (
              id.includes('/node_modules/react-markdown/') ||
              id.includes('/node_modules/remark-gfm/')
            ) {
              return 'markdown';
            }
            if (id.includes('/node_modules/lucide-react/')) {
              return 'icons';
            }
          },
        },
      },
    },
  };
});
