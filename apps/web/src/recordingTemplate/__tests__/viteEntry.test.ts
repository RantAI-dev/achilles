import { describe, expect, it } from 'bun:test';
import { resolve } from 'node:path';
import type { ConfigEnv, UserConfig } from 'vite';
import configFactory from '../../../vite.config';

const WEB_ROOT = resolve(import.meta.dir, '../../..');

async function configFor(env: ConfigEnv): Promise<UserConfig> {
  const factory = configFactory as unknown as (env: ConfigEnv) => UserConfig | Promise<UserConfig>;
  return factory(env);
}

describe('vite config for the recording template', () => {
  it('accepts the Docker host on the dev server, so Egress can fetch the template from the host', async () => {
    const config = await configFor({ command: 'serve', mode: 'development' });
    expect(config.server?.allowedHosts).toContain('host.docker.internal');
  });

  it('builds the app and the recording template as two pages, and keeps the vendor chunks', async () => {
    const config = await configFor({ command: 'build', mode: 'production' });
    expect(config.build?.rollupOptions?.input).toEqual({
      main: resolve(WEB_ROOT, 'index.html'),
      recordingTemplate: resolve(WEB_ROOT, 'recording-template.html'),
    });
    const output = config.build?.rollupOptions?.output as { manualChunks?: unknown } | undefined;
    expect(typeof output?.manualChunks).toBe('function');
  });
});
