import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe as about, expect, test } from 'vitest';
import { describe, lengthOf, pieceAtTime, piecesFrom, type Film, type Read } from './fragments';

// A minute of a test picture, a new piece every two seconds, as a camera stores it.
const FILM = new Uint8Array(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../../../../e2e/fixtures/pieces.mp4')));
const film = describe(FILM) as Film;
const u32 = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const box = (type: string, ...body: number[][]) => {
  const b = body.flat();
  return [...u32(b.length + 8), ...[...type].map((c) => c.charCodeAt(0)), ...b];
};
const zeros = (n: number) => Array<number>(n).fill(0);

/** A film's file, made up: a piece every `every` seconds, of the sizes `media` says. Only what is read is made. */
function madeUp(pieces: number, every: number, media: (i: number) => number, base = 0) {
  const starts: number[] = [];
  let size = 1000;
  for (let i = 0; i < pieces; i++) (starts.push(size), (size += 72 + 8 + media(i)));
  let reads = 0;
  const read: Read = async (from, to) => {
    reads++;
    const out = new Uint8Array(Math.min(to, size) - from);
    starts.forEach((at, i) => {
      if (at + 80 <= from || at >= to) return;
      const head = [...box('moof', box('mfhd', zeros(8)), box('traf', box('tfhd', zeros(4), u32(1), zeros(8)), box('tfdt', zeros(4), u32((base + i * every) * 25)))), ...u32(media(i) + 8), ...[...'mdat'].map((c) => c.charCodeAt(0))];
      expect(head).toHaveLength(80);
      head.forEach((x, k) => at + k >= from && at + k < from + out.length && (out[at + k - from] = x));
    });
    return out;
  };
  const it: Film = { codecs: 'avc1.640034', timescales: new Map([[1, 25]]), start: 1000 };
  return { read, size, film: it, first: { at: 1000, size: 72, time: base }, starts, reads: () => reads };
}

test('reads what a film stored in pieces says of itself', () => {
  expect(film).toMatchObject({ codecs: expect.stringMatching(/^vp09\.00\.\d\d\.08$/), start: 775 });
  expect(film.timescales.size).toBe(1);
  // The start of it is not enough until the whole description is there.
  expect(describe(FILM.subarray(0, 400))).toBe('more');
  expect(describe(FILM.subarray(0, 775))).toMatchObject({ start: 775 });
});
test('leaves every other file to the browser', () => {
  expect(describe(new TextEncoder().encode('no film at all, but some text'))).toBe('whole');
  // A film with its index first, and one with it last.
  const ftyp = box('ftyp', zeros(8));
  expect(describe(new Uint8Array([...ftyp, ...box('moov', box('mvhd', zeros(100)))]))).toBe('whole');
  expect(describe(new Uint8Array([...ftyp, ...u32(5000), ...[...'mdat'].map((c) => c.charCodeAt(0))]))).toBe('whole');
});
test('says how long a film is that does not', async () => {
  for (const media of [9_000, 1_100_000, 14_000_000]) {
    const made = madeUp(200, 5, () => media, 300);
    expect(await lengthOf(made.read, made.film, made.first, made.size)).toBe(1000);
  }
});
about('finds the piece for a moment', () => {
  const read: Read = async (from, to) => FILM.subarray(from, to);
  test('in a real file', async () => {
    const [first] = await piecesFrom(read, film, film.start, FILM.length, FILM.length);
    expect(first).toMatchObject({ at: 775, time: 0 });
    for (const [time, at] of [[0, 0], [1.9, 0], [2, 2], [31.5, 30], [59.9, 58], [80, 58]]) {
      expect((await pieceAtTime(read, film, first!, time!, 60, FILM.length)).time, `at ${time}`).toBeCloseTo(at!, 1);
    }
  });
  test('in a film of an hour and a half, with few reads, however uneven it is', async () => {
    const worst = new Map<string, number>();
    const sizes = { even: () => 1_100_000, uneven: (i: number) => (i < 700 ? 90_000 : 3_000_000 + (i % 7) * 400_000), small: () => 9_000, large: () => 14_000_000 };
    for (const [name, media] of Object.entries(sizes)) {
      const made = madeUp(988, 5, media, 300);
      for (const time of [0, 7, 2400, 3499, 3501, 4936]) {
        const before = made.reads();
        const piece = await pieceAtTime(made.read, made.film, made.first, time, 4940, made.size);
        expect(piece.at, `${name} at ${time}`).toBe(made.starts[Math.floor(time / 5)]);
        worst.set(name, Math.max(worst.get(name) ?? 0, made.reads() - before));
      }
    }
    // A browser on its own makes about two thousand.
    expect(worst.get('even')).toBeLessThan(10);
    expect(Math.max(...worst.values())).toBeLessThan(80);
  });
});
