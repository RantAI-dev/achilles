import { describe, expect, it } from 'bun:test';
import type { ConfigEnv, UserConfig } from 'vite';
import configFactory from '../../../vite.config';

describe('vite dev server', () => {
  it('proxies /v1, WebSocket included, to the local server and keeps the page origin', async () => {
    const factory = configFactory as unknown as (env: ConfigEnv) => UserConfig | Promise<UserConfig>;
    const config = await factory({ command: 'serve', mode: 'development' });
    const proxy = config.server?.proxy?.['/v1'];
    expect(proxy).toEqual(expect.objectContaining({ target: 'http://localhost:8080', ws: true, changeOrigin: false }));
  });
});
