/**
 * Where `quote` first occurs in `text`, as [start, end) of the original, ignoring case and how the
 * lines are broken. Null when it is absent or too short to mean anything.
 */
export function findQuote(text: string, quote?: string): readonly [number, number] | null {
  const want = quote ? quote.replace(/\s+/g, ' ').trim().toLowerCase() : '';
  if (want.length < 3) return null;
  // Each code unit of the normalised text remembers the character it came from, so the mark lands on
  // the original even where lowercasing lengthens a character (İ becomes two code units).
  let flat = '';
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const space = /\s/.test(text[i]!);
    if (space && flat.endsWith(' ')) continue;
    const piece = space ? ' ' : text[i]!.toLowerCase();
    flat += piece;
    for (let k = 0; k < piece.length; k++) at.push(i);
  }
  const start = flat.indexOf(want);
  return start < 0 ? null : ([at[start]!, at[start + want.length - 1]! + 1] as const);
}
