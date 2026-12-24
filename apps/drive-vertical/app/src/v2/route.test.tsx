import { afterEach, expect, it } from 'vitest';
import { followMoved, navigate } from './route';

const at = () => location.pathname + location.search + location.hash;
afterEach(() => history.replaceState(null, '', '/'));

it.each([
  // Connections' own page, and its accounts and spaces.
  ['/connections', '/settings/connections'],
  ['/connections/', '/settings/connections'],
  ['/connections#connection-github', '/settings/connections#connection-github'],
  ['/connections#source-family', '/settings/spaces/family'],
  ['/connections#elsewhere', '/settings/connections'],
  // Where accounts were before that.
  ['/settings#connection-github', '/settings/connections#connection-github'],
  ['/settings/#connection-slack', '/settings/connections#connection-slack'],
  ['/settings#source-family', '/settings/spaces/family'],
  // Left alone.
  ['/settings', '/settings'],
  ['/settings#account', '/settings#account'],
  ['/settings/spaces/family', '/settings/spaces/family'],
  ['/inbox#connection-github', '/inbox#connection-github'],
])('%s leads to %s, opened or followed', (from, to) => {
  history.replaceState({ kept: true }, '', from);
  followMoved();
  expect(at()).toBe(to);
  expect(history.state).toEqual({ kept: true });
  history.replaceState(null, '', '/');
  window.scrollTo = () => {};
  navigate(from);
  expect(at()).toBe(to);
});
