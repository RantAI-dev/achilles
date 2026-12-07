import { describe, expect, it } from 'bun:test';
import type { ConfigEnv, ProxyOptions, UserConfig } from 'vite';
import configFactory from '../../../vite.config';

async function proxies(): Promise<Record<string, string | ProxyOptions>> {
  const factory = configFactory as unknown as (env: ConfigEnv) => UserConfig | Promise<UserConfig>;
  const config = await factory({ command: 'serve', mode: 'development' });
  return config.server?.proxy ?? {};
}

// Vite treats a key that starts with ^ as a RegExp and any other key as a path prefix.
function proxied(key: string, url: string): boolean {
  return key.startsWith('^') ? new RegExp(key).test(url) : url.startsWith(key);
}

describe('vite dev server LiveKit proxy', () => {
  it('sends /rtc and /rtc/*, WebSocket included, to local LiveKit and keeps the page origin', async () => {
    const entries = Object.entries(await proxies());
    const rtc = entries.filter(([, options]) => typeof options === 'object' && options.target === 'http://localhost:7880');
    expect(rtc).toHaveLength(1);
    const [key, options] = rtc[0];
    expect(options).toEqual(expect.objectContaining({ ws: true, changeOrigin: false }));
    for (const url of ['/rtc', '/rtc?access_token=t', '/rtc/validate?access_token=t', '/rtc/v1?access_token=t']) {
      expect(proxied(key, url)).toBe(true);
    }
    for (const url of ['/rtcx', '/rtc-room', '/v1/rtc', '/twirp/livekit.RoomService/ListRooms', '/']) {
      expect(proxied(key, url)).toBe(false);
    }
  });
});
