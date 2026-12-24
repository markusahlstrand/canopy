import { isV1 } from '../address';
import { createContext, useContext, useSyncExternalStore } from 'react';

const changed = 'canopy-route';
const url = () => location.pathname + location.search;
const subscribe = (notify: () => void) => {
  addEventListener('popstate', notify);
  addEventListener(changed, notify);
  return () => {
    removeEventListener('popstate', notify);
    removeEventListener(changed, notify);
  };
};
/**
 * Connections was a page of its own, holding accounts (`#connection-<id>`) and spaces (`#source-<slug>`),
 * and before that accounts were in Settings. Both are tabs of Settings now: old addresses lead there.
 */
const moved = (url: URL) => {
  const page = /^\/(connections|settings)\/?$/.exec(url.pathname)?.[1];
  if (!page) return url;
  const space = /^#source-(.+)$/.exec(url.hash)?.[1];
  if (space) url.pathname = '/settings/spaces/' + space;
  else if (page === 'connections' || url.hash.startsWith('#connection-')) url.pathname = '/settings/connections';
  else return url;
  if (!url.hash.startsWith('#connection-')) url.hash = '';
  return url;
};
/** The same for an address opened or gone back to. Runs before anything reads it. */
export function followMoved() {
  const here = moved(new URL(location.href));
  if (here.href !== location.href) history.replaceState(history.state, '', here);
}
export function navigate(href: string, replace = false) {
  const target = moved(new URL(href, location.href));
  if (target.origin !== location.origin || isV1(target.pathname)) throw new Error('Expected a place in this version');
  if (replace) history.replaceState(null, '', target);
  else history.pushState(null, '', target);
  dispatchEvent(new Event(changed));
  window.scrollTo(0, 0);
}
/**
 * Changes the address without leaving the page: no scroll to the top, and the caller keeps its own
 * place. `state` marks an entry this app made, so a close can step back instead of adding another.
 */
export function setAddress(href: string, replace: boolean, state: unknown = null) {
  const target = new URL(href, location.href);
  if (target.origin !== location.origin || isV1(target.pathname)) throw new Error('Expected a place in this version');
  if (replace) history.replaceState(state, '', target);
  else history.pushState(state, '', target);
  dispatchEvent(new Event(changed));
}
/** Where the address points: a section, then the path inside it. */
export function readLocation(href = url()) {
  const { pathname, search } = new URL(href, location.origin);
  const [section, ...path] = pathname.replace(/\/$/, '').split('/').slice(1);
  return { href, section: section || 'my-day', path, query: new URLSearchParams(search) };
}
export const useLocation = () => readLocation(useSyncExternalStore(subscribe, url));
/** The place inside the page the address names, `#connection-github`. */
export const useHash = () => useSyncExternalStore(subscribe, () => location.hash);
export const RouteContext = createContext<ReturnType<typeof useLocation> | null>(null);
export const useRoute = () => useContext(RouteContext)!;
