import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { toast } from 'sonner';
import { resetAllStores } from '../store/resetRegistry';

type DescriptorMap = Map<string | symbol, PropertyDescriptor | undefined>;

let initialized = false;
let attached = false;
const originalDescriptors: DescriptorMap = new Map();
const domDescriptors: DescriptorMap = new Map();

/**
 * One shared window for the whole process: testing libraries capture `globalThis.document` when
 * their modules first load, so each file must see the same window object.
 */
function ensureDomInitialized(): void {
  if (initialized) return;

  const before = new Map<string | symbol, PropertyDescriptor>();
  for (const key of Reflect.ownKeys(globalThis)) {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key);
    if (desc) before.set(key, desc);
  }

  GlobalRegistrator.register({ url: 'http://localhost/' });

  for (const key of Reflect.ownKeys(globalThis)) {
    const afterDesc = Object.getOwnPropertyDescriptor(globalThis, key);
    const beforeDesc = before.get(key);
    if (
      afterDesc &&
      (!beforeDesc ||
        afterDesc.value !== beforeDesc.value ||
        afterDesc.get !== beforeDesc.get ||
        afterDesc.set !== beforeDesc.set)
    ) {
      originalDescriptors.set(key, beforeDesc);
      domDescriptors.set(key, afterDesc);
    }
  }

  initialized = true;
  attached = true;
}

export function attachDom(): void {
  ensureDomInitialized();
  if (attached) return;
  for (const [key, desc] of domDescriptors) {
    if (desc) {
      Object.defineProperty(globalThis, key, desc);
    }
  }
  attached = true;
}

export function detachDom(): void {
  if (!attached) return;
  // The window outlives the file. What a test left in the page would be found by the next file's queries.
  document.head.replaceChildren();
  document.body.replaceChildren();
  for (const [key, desc] of originalDescriptors) {
    if (desc) {
      Object.defineProperty(globalThis, key, desc);
    } else {
      delete (globalThis as Record<string | symbol, unknown>)[key];
    }
  }
  attached = false;
}

/**
 * A plain unit test has no DOM reset, so a toast it shows stays live in Sonner's module state and the
 * next file's Toaster would show it. Every DOM test file starts without any.
 */
export function dismissLeftoverToasts(): void {
  toast.dismiss();
}

let cleanupFn: (() => void) | null = null;

/**
 * Every test starts at `/`. The URL is not part of the DOM reset, and the chat room route reads it on
 * mount, so a room that an earlier test left in the path would open in the next one.
 */
export function resetWindowLocation(): void {
  if (typeof window === 'undefined') return;
  window.history.replaceState(null, '', '/');
}

export async function resetDom(): Promise<void> {
  if (!cleanupFn) {
    const rtl = await import('@testing-library/react');
    cleanupFn = rtl.cleanup;
  }
  cleanupFn();
  // Sonner keeps toasts in module-global state that outlives the per-test DOM: dismiss them here
  // so a toast one test (or file) shows cannot be replayed as live into the next test's Toaster.
  toast.dismiss();
  resetWindowLocation();
  if (typeof document !== 'undefined') {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
  }
  if (typeof localStorage !== 'undefined') {
    localStorage.clear();
  }
  if (typeof sessionStorage !== 'undefined') {
    sessionStorage.clear();
  }
  // Some tests shadow `visibilityState` with an own property and only restore it when one existed, so a
  // stale 'hidden' would mark every later test's tab hidden; dropping the shadow returns to the default.
  if (typeof document !== 'undefined') {
    const shadow = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    if (shadow?.configurable) delete (document as unknown as Record<string, unknown>).visibilityState;
  }
  // Stores reset last, after unmount and the URL reset, so the reset cannot re-render a torn-down tree and uiStore re-reads '/'.
  resetAllStores();
}
