/**
 * Cmd+K on Apple devices and Ctrl+K elsewhere.
 *
 * On a Mac, Ctrl+K in a text field deletes to the end of the line, so it is left alone there. A
 * key an editor has already taken (Cmd+K makes a link in many) arrives `defaultPrevented`, and
 * one with Shift or Alt is another shortcut. Both are left alone too.
 */
type Key = Pick<
  KeyboardEvent,
  'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing' | 'defaultPrevented' | 'repeat'
>;
export function opensPalette(e: Key, apple: boolean): boolean {
  if (e.defaultPrevented || e.isComposing || e.repeat || e.shiftKey || e.altKey) return false;
  if (apple ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return false;
  // A layout without Latin letters names the key by its own letter, so there the place decides.
  return /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() === 'k' : e.code === 'KeyK';
}

export const isApple = (nav: Pick<Navigator, 'platform' | 'userAgent'> = navigator) =>
  /mac|iphone|ipad|ipod/i.test(nav.platform || nav.userAgent);

/** The keys as they are printed, and as `aria-keyshortcuts` names them. */
export const shortcutOf = (apple: boolean, key = 'K') => ({
  label: apple ? '⌘' + key : 'Ctrl ' + key,
  aria: (apple ? 'Meta+' : 'Control+') + (key === '↵' ? 'Enter' : key),
});
