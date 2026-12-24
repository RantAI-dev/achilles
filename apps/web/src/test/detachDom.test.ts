import { afterAll, beforeAll, expect, test } from 'bun:test';
import { attachDom, detachDom } from './dom';

beforeAll(attachDom);
afterAll(detachDom);

test('the next file finds an empty page, whatever a file leaves in it', () => {
  document.body.append(document.createElement('p'));
  document.head.append(document.createElement('style'));
  detachDom();
  attachDom();
  expect([document.body.childNodes.length, document.head.childNodes.length]).toEqual([0, 0]);
});
