import { afterEach } from 'vitest';
import { configure } from '@testing-library/react';
/** What jsdom does not implement and Web Awesome's elements need. */
class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

if (!('ResizeObserver' in globalThis)) {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = NoopResizeObserver;
}

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = function scrollIntoView() {};
}

// Web Awesome's form-associated controls report validity through this, which jsdom lacks.
if (typeof ElementInternals !== 'undefined' && !ElementInternals.prototype.setValidity) {
  ElementInternals.prototype.setValidity = function setValidity() {};
  Object.defineProperty(ElementInternals.prototype, 'validity', { configurable: true, get: () => ({ valid: true }) });
}
// ...and its value, which a `wa-checkbox` sets as it renders.
if (typeof ElementInternals !== 'undefined' && !ElementInternals.prototype.setFormValue) {
  ElementInternals.prototype.setFormValue = function setFormValue() {};
}

// A place a test went to would otherwise be where the next one starts.
afterEach(() => { window.history.replaceState(null, '', '/'); });

// A first render of a section (Web Awesome elements included) can take longer than
// Testing Library's 1s default on a loaded CI runner, so a `findBy` there times out
// before the screen has drawn. The wait is still bounded; it just fits the slow machine.
configure({ asyncUtilTimeout: 5000 });
