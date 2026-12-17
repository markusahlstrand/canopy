// One calendar hue per space, shared by Calendar and My Day so a space keeps its colour.
const accents = new Map<string, number>();
export function accent(slug: string) {
  if (!accents.has(slug)) {
    let n = [...slug].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 10, 0);
    const used = new Set(accents.values());
    while (used.size < 10 && used.has(n)) n = (n + 1) % 10;
    accents.set(slug, n);
  }
  return { '--space-color': 'var(--wa-calendar-' + accents.get(slug) + ')' };
}
