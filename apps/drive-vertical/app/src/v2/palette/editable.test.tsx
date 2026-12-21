import { describe, expect, it } from 'vitest';
import { isEditable, togglesSidebar } from './shortcut';

const el = (html: string) => {
  const host = document.createElement('div');
  host.innerHTML = html;
  document.body.append(host);
  return host.firstElementChild!;
};
const press = { key: 'b', code: 'KeyB', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, isComposing: false, defaultPrevented: false, repeat: false };

describe('where Ctrl+B means bold', () => {
  it('is in text fields, text areas, rich editors and comboboxes', () => {
    for (const html of ['<input>', '<input type="search">', '<textarea></textarea>', '<div contenteditable="true"><p id="x">a</p></div>', '<div role="textbox"></div>', '<div role="combobox"></div>'])
      expect(isEditable(el(html).querySelector('#x') ?? el(html))).toBe(true);
  });
  it('is inside a shadow root too, through the event path', () => {
    const host = el('<div></div>');
    const input = document.createElement('input');
    host.attachShadow({ mode: 'open' }).append(input);
    expect(togglesSidebar(press, false, [input, host])).toBe(false);
  });
  it('is not on buttons, checkboxes or the page', () => {
    for (const html of ['<button></button>', '<input type="checkbox">', '<a href="/">x</a>', '<div></div>']) expect(isEditable(el(html))).toBe(false);
    expect(togglesSidebar(press, false, [document.body])).toBe(true);
  });
});
