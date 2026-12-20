import { afterEach, expect, it } from 'vitest';
import { followMoved, navigate } from './route';

const at = () => location.pathname + location.search + location.hash;
afterEach(() => history.replaceState(null, '', '/'));

it.each([
  // Connections' own page, and its accounts and spaces.
  ['/v2/connections', '/v2/settings/connections'],
  ['/v2/connections/', '/v2/settings/connections'],
  ['/v2/connections#connection-github', '/v2/settings/connections#connection-github'],
  ['/v2/connections#source-family', '/v2/settings/spaces/family'],
  ['/v2/connections#elsewhere', '/v2/settings/connections'],
  // Where accounts were before that.
  ['/v2/settings#connection-github', '/v2/settings/connections#connection-github'],
  ['/v2/settings/#connection-slack', '/v2/settings/connections#connection-slack'],
  ['/v2/settings#source-family', '/v2/settings/spaces/family'],
  // Left alone.
  ['/v2/settings', '/v2/settings'],
  ['/v2/settings#account', '/v2/settings#account'],
  ['/v2/settings/spaces/family', '/v2/settings/spaces/family'],
  ['/v2/inbox#connection-github', '/v2/inbox#connection-github'],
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
