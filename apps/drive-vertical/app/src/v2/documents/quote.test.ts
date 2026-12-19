import { expect, it } from 'vitest';
import { findQuote } from './quote';

const marked = (text: string, quote: string) => {
  const found = findQuote(text, quote);
  return found && text.slice(found[0], found[1]);
};
it('finds a quote ignoring case and line breaks', () => {
  expect(marked('Dear all,\nOffice at   7 Tree\nWalk.', 'office at 7 tree walk')).toBe('Office at   7 Tree\nWalk');
});
it('keeps offsets right where lowercasing lengthens a character', () => {
  expect(marked('İabc', 'abc')).toBe('abc');
  expect(marked('İİ Office', 'office')).toBe('Office');
});
it('finds nothing for an absent or tiny quote', () => {
  expect(findQuote('some text', 'other')).toBeNull();
  expect(findQuote('some text', 'so')).toBeNull();
  expect(findQuote('some text', undefined)).toBeNull();
});
it('matches a quote with itself in Greek capitals and beyond the basic plane', () => {
  expect(marked('ΛΟΓΟΣ', 'ΛΟΓΟΣ')).toBe('ΛΟΓΟΣ');
  expect(marked('see 𐐀𐐁𐐂 here', '𐐀𐐁𐐂')).toBe('𐐀𐐁𐐂');
});
