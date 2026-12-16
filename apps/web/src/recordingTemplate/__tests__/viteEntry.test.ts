import { describe, expect, it } from 'bun:test';
import type { ConfigEnv, UserConfig } from 'vite';
import configFactory from '../../../vite.config';

async function configFor(env: ConfigEnv): Promise<UserConfig> {
  const factory = configFactory as unknown as (env: ConfigEnv) => UserConfig | Promise<UserConfig>;
  return factory(env);
}

describe('vite config for the recording template', () => {
  it('accepts the Docker host on the dev server, so Egress can fetch the template from the host', async () => {
    const config = await configFor({ command: 'serve', mode: 'development' });
    expect(config.server?.allowedHosts).toContain('host.docker.internal');
  });
});
