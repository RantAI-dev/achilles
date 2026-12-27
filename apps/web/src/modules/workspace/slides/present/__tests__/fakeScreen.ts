/* happy-dom has no full screen and no wake lock: the tests put their own in place. */

export function fakeScreen() {
  const screen = {
    full: null as Element | null,
    refuses: false,
    requests: 0,
    locks: [] as { released: boolean }[],
    /** As the browser ends full screen by its own way. */
    leave() {
      screen.full = null;
      document.dispatchEvent(new Event('fullscreenchange'));
    },
    restore() {
      Reflect.deleteProperty(document, 'fullscreenEnabled');
      Reflect.deleteProperty(document, 'fullscreenElement');
      Reflect.deleteProperty(document, 'exitFullscreen');
      Reflect.deleteProperty(Element.prototype, 'requestFullscreen');
      Reflect.deleteProperty(navigator, 'wakeLock');
    },
  };
  const put = (target: object, key: string, value: PropertyDescriptor) => Object.defineProperty(target, key, { configurable: true, ...value });
  put(document, 'fullscreenEnabled', { get: () => true });
  put(document, 'fullscreenElement', { get: () => screen.full });
  put(document, 'exitFullscreen', { value: async () => screen.leave() });
  put(Element.prototype, 'requestFullscreen', {
    async value(this: Element) {
      screen.requests += 1;
      if (screen.refuses) throw new Error('refused');
      screen.full = this;
      document.dispatchEvent(new Event('fullscreenchange'));
    },
  });
  put(navigator, 'wakeLock', {
    value: {
      async request() {
        const lock = { released: false, release: async () => void (lock.released = true) };
        screen.locks.push(lock);
        return lock;
      },
    },
  });
  return screen;
}
