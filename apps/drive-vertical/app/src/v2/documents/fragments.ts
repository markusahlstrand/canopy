/**
 * Reads an MP4 that is stored in pieces ("fragmented"), as cameras and recorders write one while they film: a short
 * description, then a piece for every few seconds, and nothing that says where each piece is. A browser given such a
 * file goes through every piece before it starts, hundreds of requests for a long film. `pieces.ts` plays it a piece at
 * a time instead, with what is read here. No DOM, so it can be tested on bytes.
 */

/** Bytes `from` up to, not including, `to`. */
export type Read = (from: number, to: number) => Promise<Uint8Array>;
export interface Film {
  /** With its codecs, as a browser is asked whether it plays it. */
  codecs: string;
  /** Seconds, or undefined when the file does not say. */
  duration?: number;
  /** Units a second, by track. */
  timescales: Map<number, number>;
  /** Where the description ends. */
  start: number;
}
/** Where a piece starts, in the file and in the film. `size` is that of its own header, without the media after it. */
export interface Piece { at: number; size: number; time: number }

const text = (b: Uint8Array, at: number, n = 4) => String.fromCharCode(...b.subarray(at, at + n));
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const hex = (n: number) => n.toString(16).padStart(2, '0');
const two = (n: number) => String(n).padStart(2, '0');

interface Box { type: string; at: number; body: number; end: number }
/** The box at `at`, whether or not all of it is here; null when not even its header is, or it is no box. */
function boxAt(b: Uint8Array, at: number): Box | null {
  if (at + 8 > b.length) return null;
  const v = view(b);
  let size = v.getUint32(at);
  let head = 8;
  if (size === 1) {
    if (at + 16 > b.length) return null;
    size = Number(v.getBigUint64(at + 8));
    head = 16;
  }
  return size < head ? null : { type: text(b, at + 4), at, body: at + head, end: at + size };
}
function boxes(b: Uint8Array, from: number, to: number): Box[] {
  const found: Box[] = [];
  for (let at = from; at < to; ) {
    const box = boxAt(b, at);
    if (!box || box.end > to) break;
    found.push(box);
    at = box.end;
  }
  return found;
}
function inside(b: Uint8Array, box: Box | undefined, ...path: string[]): Box | undefined {
  for (const type of path) box = box && boxes(b, box.body, box.end).find((x) => x.type === type);
  return box;
}

/**
 * What the start of a file says. `more`: the description goes on after these bytes. `whole`: it is not stored in pieces,
 * or not in a way that is understood here, so the browser is best at it.
 */
export function describe(head: Uint8Array): Film | 'more' | 'whole' {
  let at = 0;
  for (;;) {
    const box = boxAt(head, at);
    if (!box) return head.length - at < 16 ? 'more' : 'whole';
    if (at === 0 && box.type !== 'ftyp') return 'whole';
    if (box.type === 'mdat') return 'whole';
    if (box.type === 'moov') return box.end > head.length ? 'more' : (filmOf(head, box) ?? 'whole');
    at = box.end;
    if (at >= head.length) return 'more';
  }
}

function filmOf(b: Uint8Array, moov: Box): Film | null {
  const v = view(b);
  const mvex = inside(b, moov, 'mvex');
  const mvhd = inside(b, moov, 'mvhd');
  if (!mvex || !mvhd) return null;
  const scale = v.getUint32(mvhd.body + (b[mvhd.body] ? 20 : 12));
  const mehd = inside(b, mvex, 'mehd');
  const long = mehd ? (b[mehd.body] ? Number(v.getBigUint64(mehd.body + 4)) : v.getUint32(mehd.body + 4)) : 0;
  const timescales = new Map<number, number>();
  const codecs: string[] = [];
  for (const trak of boxes(b, moov.body, moov.end).filter((x) => x.type === 'trak')) {
    const tkhd = inside(b, trak, 'tkhd');
    const mdhd = inside(b, trak, 'mdia', 'mdhd');
    const stsd = inside(b, trak, 'mdia', 'minf', 'stbl', 'stsd');
    const codec = stsd && codecOf(b, stsd);
    // A track of another kind (captions, camera data) is refused by the players this is for.
    if (!tkhd || !mdhd || !codec) return null;
    codecs.push(codec);
    timescales.set(v.getUint32(tkhd.body + (b[tkhd.body] ? 20 : 12)), v.getUint32(mdhd.body + (b[mdhd.body] ? 20 : 12)));
  }
  if (!codecs.length) return null;
  return { codecs: codecs.join(','), duration: long && scale ? long / scale : undefined, timescales, start: moov.end };
}

function codecOf(b: Uint8Array, stsd: Box): string | null {
  const entry = boxAt(b, stsd.body + 8);
  if (!entry || entry.end > stsd.end) return null;
  // A picture's settings come after 78 bytes of its own, a sound's after 28.
  const setting = (type: string, skip: number) => boxes(b, entry.body + skip, entry.end).find((x) => x.type === type)?.body;
  const { type } = entry;
  if (type === 'avc1' || type === 'avc3') {
    const c = setting('avcC', 78);
    return c === undefined ? null : `${type}.${hex(b[c + 1]!)}${hex(b[c + 2]!)}${hex(b[c + 3]!)}`;
  }
  if (type === 'hvc1' || type === 'hev1') {
    const c = setting('hvcC', 78);
    if (c === undefined) return null;
    const first = b[c + 1]!;
    let compatible = 0;
    for (let i = 0, n = view(b).getUint32(c + 2); i < 32; i++, n >>>= 1) compatible = ((compatible << 1) | (n & 1)) >>> 0;
    const limits = [...b.subarray(c + 6, c + 12)];
    while (limits.length && !limits.at(-1)) limits.pop();
    return [type, ['', 'A', 'B', 'C'][first >> 6]! + (first & 31), compatible.toString(16), (first & 32 ? 'H' : 'L') + b[c + 12]!, ...limits.map((x) => x.toString(16))].join('.');
  }
  if (type === 'vp09') {
    const c = setting('vpcC', 78);
    return c === undefined ? null : `vp09.${two(b[c + 4]!)}.${two(b[c + 5]!)}.${two(b[c + 6]! >> 4)}`;
  }
  if (type === 'av01') {
    const c = setting('av1C', 78);
    if (c === undefined) return null;
    const depth = b[c + 2]! & 64 ? (b[c + 2]! & 32 ? 12 : 10) : 8;
    return `av01.${b[c + 1]! >> 5}.${two(b[c + 1]! & 31)}${b[c + 2]! & 128 ? 'H' : 'M'}.${two(depth)}`;
  }
  if (type === 'mp4a') {
    const c = setting('esds', 28);
    return c === undefined ? null : aacOf(b, c + 4, entry.end);
  }
  if (type === 'Opus') return 'opus';
  if (type === 'fLaC') return 'flac';
  return type === 'ac-3' || type === 'ec-3' ? type : null;
}
/** `mp4a.40.2` and its like: the kind of sound, and for AAC which kind of that. */
function aacOf(b: Uint8Array, at: number, end: number): string | null {
  const body = (tag: number) => {
    if (b[at++] !== tag) return false;
    while (at < end && b[at]! & 128) at++;
    at++;
    return true;
  };
  if (!body(3)) return null;
  const flags = b[at + 2]!;
  at += 3 + (flags & 128 ? 2 : 0);
  if (flags & 64) at += 1 + b[at]!;
  if (flags & 32) at += 2;
  if (!body(4)) return null;
  const kind = b[at]!;
  at += 13;
  if (kind !== 0x40) return `mp4a.${hex(kind)}`;
  if (!body(5) || at + 1 >= end) return null;
  const which = b[at]! >> 3;
  return `mp4a.40.${which === 31 ? 32 + (((b[at]! & 7) << 3) | (b[at + 1]! >> 5)) : which}`;
}

/** The piece whose header starts at `at` in `b`, which is `base` in the file. `short`: more bytes are needed to tell. */
function pieceAt(b: Uint8Array, at: number, base: number, film: Film): Piece | 'short' | null {
  if (at + 24 > b.length) return 'short';
  const v = view(b);
  const size = v.getUint32(at);
  if (text(b, at + 4) !== 'moof' || size < 24 || size > 32 << 20) return null;
  // Its first box is always this one, of this size: the four letters alone may stand anywhere in a film.
  if (v.getUint32(at + 8) !== 16 || text(b, at + 12) !== 'mfhd') return null;
  let next = at + 24;
  let traf: Box | null;
  for (;;) {
    traf = boxAt(b, next);
    if (!traf) return 'short';
    if (traf.type === 'traf') break;
    if ((next = traf.end) >= at + size) return null;
  }
  let track: number | undefined;
  for (next = traf.body; next < traf.end; ) {
    const box = boxAt(b, next);
    if (!box || box.body + 12 > b.length) return 'short';
    if (box.type === 'tfhd') track = v.getUint32(box.body + 4);
    if (box.type === 'tfdt') {
      const scale = film.timescales.get(track ?? -1);
      if (!scale) return null;
      return { at: base + at, size, time: (b[box.body] ? Number(v.getBigUint64(box.body + 4)) : v.getUint32(box.body + 4)) / scale };
    }
    next = box.end;
  }
  return null;
}

/** Enough for a piece's header with what is read of it. */
const HEADER = 4096;
const STEP = 512 * 1024;

/** The next pieces that start in `from` up to `to`: those in the first stretch that has any. */
export async function piecesFrom(read: Read, film: Film, from: number, to: number, size: number): Promise<Piece[]> {
  for (let start = from; start < to; start += STEP) {
    // A little more than the step, so that a header on the edge is whole in one of the two.
    const bytes = await read(start, Math.min(size, start + STEP + HEADER));
    const found: Piece[] = [];
    for (let i = 0; i < Math.min(bytes.length - 8, STEP, to - start); i++) {
      if (bytes[i + 4] !== 0x6d || bytes[i + 5] !== 0x6f || bytes[i + 6] !== 0x6f || bytes[i + 7] !== 0x66) continue;
      const piece = pieceAt(bytes, i, start, film);
      if (piece && piece !== 'short') found.push(piece);
    }
    if (found.length) return found;
  }
  return [];
}
/** The one after it: past its header and the media that belongs to it. */
async function pieceAfter(read: Read, film: Film, piece: Piece, size: number): Promise<Piece | null> {
  for (let at = piece.at + piece.size; at + 24 < size; ) {
    const bytes = await read(at, Math.min(size, at + HEADER));
    const next = pieceAt(bytes, 0, at, film);
    if (next) return next === 'short' ? null : next;
    const box = boxAt(bytes, 0);
    if (!box) return null;
    at += box.end;
  }
  return null;
}

/**
 * The piece that is playing at `time`, seconds from where the film starts. Nothing says where it is, so it is looked
 * for where it would be if every second took as many bytes, and closer from there: a handful of short reads in a film
 * of any length.
 */
export async function pieceAtTime(read: Read, film: Film, first: Piece, time: number, duration: number, size: number): Promise<Piece> {
  const wanted = time + first.time;
  let low = first;
  let high = { at: size, time: Math.max(duration, time) + first.time };
  let halve = false;
  for (let turn = 0; turn < 60 && low.time < wanted; turn++) {
    const next = await pieceAfter(read, film, low, size);
    if (!next || next.time > wanted || next.at >= high.at) break;
    const [seconds, bytes] = [next.time - low.time, next.at - low.at];
    low = next;
    // A few pieces away: from one to the next is quicker than looking.
    if (wanted - low.time < 4 * seconds) continue;
    const from = low.at + low.size;
    const left = high.at - from;
    // By halves where that came no closer, in a film whose seconds take very different numbers of bytes.
    const part = halve || high.time <= low.time ? 0.5 : (wanted - low.time) / (high.time - low.time);
    // One piece early, so that it is the next one that is found.
    const guess = Math.max(from, Math.floor(from + part * left) - bytes);
    const found = await piecesFrom(read, film, guess, high.at, size);
    const before = found.findLast((p) => p.time <= wanted);
    const after = found.find((p) => p.time > wanted);
    if (before) low = before;
    if (before && after) break;
    if (after) high = after;
    else if (!found.length) high = { at: guess, time: high.time };
    halve = high.at - low.at > left / 2;
  }
  return low;
}

/** How long a film is that does not say so: its last piece, and as long again as the one before it. */
export async function lengthOf(read: Read, film: Film, first: Piece, size: number): Promise<number> {
  for (let back = 2 * STEP; ; back *= 4) {
    let from = Math.max(first.at, size - back);
    let last: Piece | undefined;
    let before: Piece | undefined;
    for (let found: Piece[]; (found = await piecesFrom(read, film, from, size, size)).length; from = last!.at + last!.size) {
      for (const piece of found) [before, last] = [last, piece];
    }
    if (last && (before || from <= first.at)) return last.time - first.time + (before ? last.time - before.time : 0);
    if (back >= size) return 0;
  }
}
