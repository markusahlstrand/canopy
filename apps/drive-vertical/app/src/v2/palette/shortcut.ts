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

/** Is this a place where B means bold, or a letter being typed? Looks through shadow roots, where a field's own input is. */
export function isEditable(target: EventTarget | null | undefined): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false;
  if (target.closest('[contenteditable=""], [contenteditable="true"], [role="textbox"], [role="combobox"], [role="searchbox"]')) return true;
  const field = target.closest('input, textarea, select');
  if (!field) return false;
  if (field instanceof HTMLInputElement) return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(field.type);
  return true;
}

/**
 * Cmd+B on Apple devices and Ctrl+B elsewhere: show or hide the sidebar.
 *
 * Bold in every editor and text field uses the same key, so it only acts when focus is not in one
 * (`path` is the event's composed path, whose first element is the focused thing even inside a shadow root).
 */
export function togglesSidebar(e: Key, apple: boolean, path: EventTarget[] = []): boolean {
  if (e.defaultPrevented || e.isComposing || e.repeat || e.shiftKey || e.altKey) return false;
  if (apple ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return false;
  if (!(/^[a-z]$/i.test(e.key) ? e.key.toLowerCase() === 'b' : e.code === 'KeyB')) return false;
  return !isEditable(path[0]);
}
