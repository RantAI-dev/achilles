import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserContainer } from '../browser.ts';
import { runArgs, type ContainerSpec } from '../docker.ts';
import { sendersContainer } from '../senders.ts';
import { cpuStatPath, deathStopsRun, parseCpuStat, ServerDidNotStart, serverFault, withStack, type StackOptions } from '../stack.ts';
import { joinToken, serviceToken } from '../token.ts';

const spec: ContainerSpec = { part: 'ana', image: 'i', command: ['go'], net: { ip: '10.231.0.20' }, memory: '1g', cpus: 2, pids: 64 };
const text = (more: Partial<ContainerSpec> = {}) => runArgs('mrig-1', { ...spec, ...more }).join(' ');

describe('a container', () => {
  test('has a label, limits and no rights', () => {
    for (const part of ['--name mrig-1-ana', '--label achilles.media-rig=mrig-1', '--cap-drop ALL', 'no-new-privileges',
      '--memory 1g', '--cpus 2', '--pids-limit 64', '--network mrig-1 --ip 10.231.0.20']) {
      expect(text()).toContain(part);
    }
    expect(text().includes('--cap-add')).toBe(false);
  });

  test('gets NET_ADMIN only when it shapes', () => {
    expect(text({ netAdmin: true })).toContain('--cap-add NET_ADMIN');
    const browser = browserContainer('firefox', { people: ['ana'], ip: '10.231.0.20', driver: '10.231.0.11:8000' });
    expect(runArgs('mrig-1', browser).includes('--cap-add')).toBe(false);
    expect(runArgs('mrig-1', browser).join(' ')).toContain('--ulimit nice=30:30');
  });

  test('shares a network space instead of having an address', () => {
    expect(text({ net: { shareWith: 'server' } })).toContain('--network container:mrig-1-server');
  });

  test('is held to its cores, seccomp file and mounts', () => {
    const args = text({ cores: '4-7', seccomp: '/s.json', mounts: [{ from: '/a', to: '/b' }, { from: '/c', to: '/d', write: true }] });
    expect(args).toContain('--cpuset-cpus 4-7');
    expect(args).toContain('--security-opt seccomp=/s.json');
    expect(args).toContain('--volume /a:/b:ro --volume /c:/d ');
  });

  test('senders container drops capabilities and keeps credentials in env', () => {
    const spec = sendersContainer({
      part: 'senders-1',
      ip: '10.231.0.13',
      serverUrl: 'http://10.231.0.10:7880',
      keys: { key: 'rig', secret: 'made-up-secret' },
      room: 'many-tracks',
      count: 200,
    });
    const args = runArgs('mrig-1', spec);
    expect(args.join(' ')).toContain('--cap-drop ALL --security-opt no-new-privileges');
    expect(args.join(' ')).toContain('--memory 1g --memory-swap 1g --cpus 2 --pids-limit 512');
    expect(spec.command.join(' ')).not.toContain('made-up-secret');
    expect(spec.env?.LIVEKIT_API_SECRET).toBe('made-up-secret');
  });
});

describe('a stack is refused before anything starts', () => {
  const refused = async (more: Partial<StackOptions>) => {
    const options = { recipe: {}, out: '/nowhere', scripts: { page: '' }, browsers: [{ kind: 'chrome', people: ['ana', 'ben'] }], ...more };
    return withStack(options as StackOptions, () => Promise.resolve('started')).catch((error: Error) => error.message);
  };

  test('when the shaped person shares a browser', async () => {
    expect(await refused({ shaped: 'ana' })).toBe('ana needs a browser alone to be shaped');
  });

  test('when names clash or cores make no sense', async () => {
    expect(await refused({ browsers: [{ kind: 'chrome', people: ['ana', 'ana'] }] })).toBe('two people have the same name');
    expect(await refused({ browsers: [{ kind: 'chrome', people: ['server'] }] })).toBe('"server" is the name of a container');
    expect(await refused({ cores: '0-3 --privileged' })).toBe('not a set of cores: 0-3 --privileged');
  });

  test('when the folder holds an earlier run, whose events would mix with the new ones', async () => {
    const out = mkdtempSync(join(tmpdir(), 'stack-test-'));
    writeFileSync(join(out, 'run.json'), '{}');
    expect(await refused({ out })).toBe(`${out} already holds a run`);
    rmSync(out, { recursive: true });
  });
});

test('only what the server itself did counts as a server that did not start', () => {
  const its = (reason: string) => serverFault(new Error(reason)) instanceof ServerDidNotStart;
  expect(its('the start of the server took longer than 20 s')).toBe(true);
  expect(its('the container server stopped by itself')).toBe(true);
  expect(its('docker run failed: no such image')).toBe(true);
  expect(its('the container driver stopped by itself')).toBe(false);
  expect(its('interrupted')).toBe(false);
});

test('a sender container is ignored only when it exited with code 0', () => {
  expect(deathStopsRun('senders-1', '0')).toBe(false);
  expect(deathStopsRun('senders-1', '1')).toBe(true);
  expect(deathStopsRun('senders-1', '137')).toBe(true);
  expect(deathStopsRun('senders-1', undefined)).toBe(true);
  expect(deathStopsRun('server', '0')).toBe(true);
});

test('the token of a person carries the grants and the right signature', () => {
  const keys = { key: 'rig', secret: 'made up' };
  const [head, body, signature] = joinToken(keys, 'ana', { room: 'one', canPublish: false }, 1_000_000).split('.');
  const claims = JSON.parse(Buffer.from(body ?? '', 'base64url').toString()) as Record<string, unknown>;
  expect(claims.sub).toBe('ana');
  expect(claims.nbf).toBe(990);
  expect(claims.video).toEqual({ room: 'one', roomJoin: true, canPublish: false, canSubscribe: true, canPublishData: true });
  expect(signature).toBe(createHmac('sha256', 'made up').update(`${head}.${body}`).digest('base64url'));
});

test('the token of a call to the server names nobody, allows only that call and lasts a minute', () => {
  const [, body] = serviceToken({ key: 'rig', secret: 'made up' }, { roomAdmin: true, room: 'one' }, 1_000_000).split('.');
  const claims = JSON.parse(Buffer.from(body ?? '', 'base64url').toString()) as unknown;
  expect(claims).toEqual({ iss: 'rig', nbf: 1000, exp: 1060, video: { roomAdmin: true, room: 'one' } });
});

test('throttling is read from the counters of the container', () => {
  const stat = 'usage_usec 27271376\nuser_usec 1\nnr_periods 782\nnr_throttled 4\nthrottled_usec 9\n';
  expect(parseCpuStat(stat)).toEqual({ periods: 782, throttled: 4, usedMs: 27271 });
});

test('the counters of a container are found on the host from the group of its process', () => {
  expect(cpuStatPath('0::/system.slice/docker-abc.scope\n')).toBe('/sys/fs/cgroup/system.slice/docker-abc.scope/cpu.stat');
  // The old layout has one line per controller, and no file of this kind.
  expect(cpuStatPath('4:cpu,cpuacct:/docker/abc\n')).toBeNull();
  // A process that is gone from its group would otherwise read the counters of the whole machine.
  expect(cpuStatPath('0::/\n')).toBeNull();
});
