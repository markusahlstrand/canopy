import { describe, expect, it } from 'vitest';
import { isApple, opensPalette, shortcutOf, togglesSidebar } from './shortcut';

const key = (over: Partial<Parameters<typeof opensPalette>[0]> = {}) => ({
  key: 'k', code: 'KeyK', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, defaultPrevented: false, repeat: false, ...over,
});
describe('the palette shortcut', () => {
  it('is Cmd+K on a Mac, where Ctrl+K keeps deleting to the end of the line', () => {
    expect(opensPalette(key({ metaKey: true }), true)).toBe(true);
    expect(opensPalette(key({ ctrlKey: true }), true)).toBe(false);
    expect(opensPalette(key({ metaKey: true, ctrlKey: true }), true)).toBe(false);
  });
  it('is Ctrl+K elsewhere, where the Windows key belongs to the system', () => {
    expect(opensPalette(key({ ctrlKey: true }), false)).toBe(true);
    expect(opensPalette(key({ metaKey: true }), false)).toBe(false);
  });
  it('leaves other shortcuts, a key an editor took, a held key and an IME alone', () => {
    const ctrl = { ctrlKey: true };
    for (const over of [{ shiftKey: true }, { altKey: true }, { defaultPrevented: true }, { repeat: true }, { isComposing: true }])
      expect(opensPalette(key({ ...ctrl, ...over }), false)).toBe(false);
    expect(opensPalette(key(), false)).toBe(false);
    expect(opensPalette(key({ ...ctrl, key: 'j', code: 'KeyJ' }), false)).toBe(false);
  });
  it('goes by the letter where the layout has one, and by the place where it does not', () => {
    expect(opensPalette(key({ ctrlKey: true, key: 'K' }), false)).toBe(true);
    // Dvorak prints T where QWERTY has K.
    expect(opensPalette(key({ ctrlKey: true, key: 't' }), false)).toBe(false);
    expect(opensPalette(key({ ctrlKey: true, key: 'k', code: 'KeyV' }), false)).toBe(true);
    expect(opensPalette(key({ ctrlKey: true, key: 'л' }), false)).toBe(true);
  });
  it('is named as the device prints it', () => {
    expect(isApple({ platform: 'MacIntel', userAgent: '' })).toBe(true);
    expect(isApple({ platform: '', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)' })).toBe(true);
    expect(isApple({ platform: 'Win32', userAgent: '' })).toBe(false);
    expect(shortcutOf(true)).toEqual({ label: '⌘K', aria: 'Meta+K' });
    expect(shortcutOf(false)).toEqual({ label: 'Ctrl K', aria: 'Control+K' });
  });
});

describe('the sidebar shortcut', () => {
  const b = (over: Partial<Parameters<typeof togglesSidebar>[0]> = {}) => key({ key: 'b', code: 'KeyB', ...over });
  it('is Cmd+B on a Mac and Ctrl+B elsewhere', () => {
    expect(togglesSidebar(b({ metaKey: true }), true)).toBe(true);
    expect(togglesSidebar(b({ ctrlKey: true }), true)).toBe(false);
    expect(togglesSidebar(b({ ctrlKey: true }), false)).toBe(true);
    expect(togglesSidebar(b({ metaKey: true }), false)).toBe(false);
  });
  it('leaves other keys, Shift or Alt, held keys and keys an editor took alone', () => {
    for (const over of [{ shiftKey: true }, { altKey: true }, { repeat: true }, { defaultPrevented: true }])
      expect(togglesSidebar(b({ ctrlKey: true, ...over }), false)).toBe(false);
    expect(togglesSidebar(key({ ctrlKey: true }), false)).toBe(false);
  });
});
