import { join } from 'node:path';
import { PORT } from '../driver/protocol.ts';
import type { BrowserKind } from '../types.ts';
import type { ContainerSpec } from './docker.ts';

export const CHROME_IMAGE = 'achilles-w3128-shaped-chrome:local';
const FIREFOX_IMAGE = 'selenium/standalone-firefox:latest';
const FILES = '/rig-browser';
const PROFILE = '/tmp/profile';

const CHROME = [
  'google-chrome',
  '--headless=new',
  // Its own sandbox needs rights the container does not have. The container is the sandbox.
  '--no-sandbox',
  '--disable-gpu',
  '--no-first-run',
  '--disable-background-networking',
  '--autoplay-policy=no-user-gesture-required',
  '--window-size=1280,1000',
  `--user-data-dir=${PROFILE}`,
  '--enable-logging=stderr',
].join(' ');

/** A browser that opens the page of these people. The page comes from a forwarder on its own localhost. */
export function browserContainer(
  kind: BrowserKind,
  given: { people: string[]; ip: string; driver: string; cores?: string },
): ContainerSpec {
  const url = `http://localhost:${PORT}/?who=${given.people.join(',')}`;
  const chrome = `mkdir -p ${PROFILE}/Default && cp ${FILES}/chrome.preferences.json ${PROFILE}/Default/Preferences && exec ${CHROME} "$1"`;
  const start = kind === 'chrome' ? chrome : `exec bash ${FILES}/firefox.sh "$1"`;
  const forward = `perl ${FILES}/forwarder.pl ${PORT} ${given.driver.replace(':', ' ')} &`;
  return {
    part: given.people[0] as string,
    image: kind === 'chrome' ? CHROME_IMAGE : FIREFOX_IMAGE,
    entrypoint: 'sh',
    command: ['-c', `${forward} ${start}`, 'sh', url],
    net: { ip: given.ip },
    memory: '2g',
    cpus: 3,
    pids: 768,
    shm: '512m',
    cores: given.cores,
    // Lets the browser put its audio thread first, as it does on a normal computer.
    ulimits: ['nice=30:30'],
    // The Chrome image has root as its user, the Firefox image one of its own.
    user: kind === 'chrome' ? '1000:1000' : undefined,
    env: { HOME: '/tmp' },
    mounts: [{ from: join(import.meta.dir, 'browser'), to: FILES }],
  };
}
