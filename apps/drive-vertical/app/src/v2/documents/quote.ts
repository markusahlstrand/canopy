/**
 * Lowercased and with each run of whitespace made one space, a code point at a time. Each code unit of
 * the result remembers the character it came from, so a match can be marked in the original even where
 * lowercasing lengthens a character (İ becomes two code units).
 */
function normalise(text: string) {
  let flat = '';
  const at: number[] = [];
  for (let i = 0; i < text.length; ) {
    const point = String.fromCodePoint(text.codePointAt(i)!);
    const space = /^\s$/.test(point);
    if (!(space && flat.endsWith(' '))) {
      const piece = space ? ' ' : point.toLowerCase();
      flat += piece;
      for (let k = 0; k < piece.length; k++) at.push(i);
    }
    i += point.length;
  }
  return { flat, at };
}

/**
 * Where `quote` first occurs in `text`, as [start, end) of the original, ignoring case and how the
 * lines are broken. Null when it is absent or too short to mean anything.
 */
export function findQuote(text: string, quote?: string): readonly [number, number] | null {
  const want = quote ? normalise(quote.trim()).flat : '';
  if (want.length < 3) return null;
  const { flat, at } = normalise(text);
  const start = flat.indexOf(want);
  if (start < 0) return null;
  const last = at[start + want.length - 1]!;
  // The end is the end of the last character matched, which may be more than one code unit.
  return [at[start]!, last + String.fromCodePoint(text.codePointAt(last)!).length] as const;
}

/** The quote, and then its beginning and its end: the text a fact was read from may break elsewhere than the page's. */
export function quoteTries(quote: string): string[] {
  const words = quote.trim().split(/\s+/);
  return words.length < 9 ? [words.join(' ')] : [words.join(' '), words.slice(0, 6).join(' '), words.slice(-6).join(' ')];
}
