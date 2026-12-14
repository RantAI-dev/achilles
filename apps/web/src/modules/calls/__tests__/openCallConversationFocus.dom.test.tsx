// Opening the call's conversation from a call must leave the cursor in the composer. The chat
// view can still be settling (the full call view closing, the conversation loading, the composer
// node being replaced), so one focus attempt is not enough; but focus the person moved elsewhere
// is never taken back.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup } from '@testing-library/react';
import { focusComposer } from '../useOpenCallConversation';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let cancels: Array<() => void> = [];
const origRaf = globalThis.requestAnimationFrame;
const origCancel = globalThis.cancelAnimationFrame;
const origMatchMedia = window.matchMedia;

function makeInput(parent: HTMLElement, disabled = false): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'text';
  input.setAttribute('aria-label', 'Message input');
  input.disabled = disabled;
  parent.appendChild(input);
  return input;
}

beforeEach(() => {
  cancels = [];
  // Deterministic frames: each callback runs on a short timer instead of the display clock.
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
    setTimeout(() => cb(performance.now()), 10)) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});

afterEach(() => {
  for (const cancel of cancels) cancel();
  globalThis.requestAnimationFrame = origRaf;
  globalThis.cancelAnimationFrame = origCancel;
  window.matchMedia = origMatchMedia;
  cleanup();
  document.body.innerHTML = '';
});

describe('focusComposer', () => {
  it('keeps focus when the composer node is replaced while the conversation settles', async () => {
    const first = makeInput(document.body);
    const cancel = focusComposer();
    cancels.push(cancel);
    await sleep(50);
    expect(document.activeElement).toBe(first);

    const second = makeInput(document.body);
    first.replaceWith(second);
    await sleep(120);
    expect(document.activeElement).toBe(second);
  });

  it('focuses the composer once it becomes enabled', async () => {
    const input = makeInput(document.body, true);
    const cancel = focusComposer();
    cancels.push(cancel);
    await sleep(40);
    input.disabled = false;
    await sleep(120);
    expect(document.activeElement).toBe(input);
  });

  it('never takes focus back from a person who moved it', async () => {
    makeInput(document.body);
    const other = document.createElement('button');
    other.type = 'button';
    other.textContent = 'Elsewhere';
    document.body.appendChild(other);

    const cancel = focusComposer();
    cancels.push(cancel);
    await sleep(50);
    other.focus();
    await sleep(150);
    expect(document.activeElement).toBe(other);
  });

  it('does not focus on a phone width', async () => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('767'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    const input = makeInput(document.body);
    const cancel = focusComposer();
    cancels.push(cancel);
    await sleep(80);
    expect(document.activeElement).not.toBe(input);
  });
});
