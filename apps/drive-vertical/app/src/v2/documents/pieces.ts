import { describe, lengthOf, pieceAtTime, piecesFrom, type Film, type Piece } from './fragments';

/**
 * Plays a film that is stored in pieces, from the space's own storage. Its bytes are asked for here rather than by the
 * browser's player, so it starts at once, goes straight to any moment, and takes a new link while it plays without a
 * stop. What a browser plays well itself is left to it (`at-source.tsx`).
 */

/** The storage, or Canopy, would not give the file. `problem` is what Canopy answered, if it was Canopy. */
export class Refused extends Error {
  constructor(readonly problem: { status: number }) {
    super('refused');
  }
}
type Opened = { url: string; size: number };

/** A link is good for a minute. */
const LINK = 45_000;
/** How long one answer may take, all of it. A link takes longest the first time: the storage is then checked. */
const PATIENCE = 45_000;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The file at the storage, read by its bytes with links that are renewed as they run out. */
export class AtStorage {
  private link?: Opened & { until: number };
  private asking?: Promise<Opened>;
  private round = 0;
  /** `address`: the open route, another one each round so that nothing remembers the last link. */
  constructor(private readonly address: (round: number) => string, private readonly ended: AbortSignal) {}

  /** A link to go on with, and the start of the file when `head` asks for it. */
  async open(head?: (sofar: Uint8Array) => boolean): Promise<Opened & { head: Uint8Array }> {
    const stop = new AbortController();
    const end = () => stop.abort();
    this.ended.addEventListener('abort', end);
    const late = setTimeout(end, PATIENCE);
    try {
      const until = Date.now() + LINK;
      // boundary-lint-allow R14 the open route is the platform's own mount (`mountSourceItemOpen`), not an operation the generated client has: it answers a redirect to the storage
      const response = await fetch(this.address(this.round++), { credentials: 'same-origin', cache: 'no-store', signal: stop.signal });
      // boundary-lint-end R14
      if (!response.ok) throw new Refused({ ...((await response.json().catch(() => ({}))) as object), status: response.status });
      this.link = { url: response.url, size: Number(response.headers.get('content-length')) || (this.link?.size ?? 0), until };
      let got = new Uint8Array();
      const reader = head && response.body?.getReader();
      while (reader && !head!(got)) {
        const { value, done } = await reader.read();
        if (done) break;
        const all = new Uint8Array(got.length + value.length);
        all.set(got);
        all.set(value, got.length);
        got = all;
      }
      return { ...this.link, head: got };
    } finally {
      clearTimeout(late);
      this.ended.removeEventListener('abort', end);
      // The answer is the whole file: only its address, and its start, were wanted.
      stop.abort();
    }
  }

  private async current(): Promise<Opened> {
    if (this.link && Date.now() < this.link.until) return this.link;
    return (this.asking ??= this.open().finally(() => (this.asking = undefined)));
  }

  /** Whether a page may read a part of the file here: a storage may give it whole only, or not to a page at all. */
  async givesParts(): Promise<boolean> {
    try {
      const { url } = await this.current();
      const response = await fetch(url, { headers: { range: 'bytes=0-15' }, cache: 'no-store', signal: AbortSignal.any([this.ended, AbortSignal.timeout(PATIENCE)]) });
      void response.body?.cancel();
      return response.status === 206;
    } catch {
      return false;
    }
  }

  /** The bytes `from` up to `to`. Tried again a few times: a phone changes network, a tunnel starts over. */
  async read(from: number, to: number, signal: AbortSignal): Promise<Uint8Array> {
    for (let tries = 0; ; tries++) {
      try {
        const { url } = await this.current();
        signal.throwIfAborted();
        const response = await fetch(url, { headers: { range: `bytes=${from}-${to - 1}` }, cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(PATIENCE)]) });
        if (response.status !== 206) {
          void response.body?.cancel();
          this.link &&= { ...this.link, until: 0 };
          throw new Error(`storage answered ${response.status}`);
        }
        return new Uint8Array(await response.arrayBuffer());
      } catch (e) {
        if (signal.aborted || e instanceof Refused) throw e;
        if (tries === 4) throw new Refused({ status: 0 });
        await pause(300 * 2 ** tries);
        signal.throwIfAborted();
      }
    }
  }
}

type Source = MediaSource & { streaming?: boolean };
/** An iPhone has one of its own, which also says when it wants more. */
function maker(): { new (): Source; isTypeSupported(type: string): boolean } | undefined {
  const w = window as { MediaSource?: typeof MediaSource; ManagedMediaSource?: typeof MediaSource };
  return w.MediaSource ?? w.ManagedMediaSource;
}

/** Enough of the start for the description of a film in pieces. One that has more to say is not stored that way. */
const HEAD = 256 * 1024;

/**
 * Looks at how the file is stored. A film in pieces that this browser plays is answered with its description;
 * otherwise `film` is null and `url` a link the browser may play itself.
 */
export async function lookAt(storage: AtStorage, kind: 'video' | 'audio'): Promise<{ film: Film | null; type: string; size: number; url: string }> {
  let said: ReturnType<typeof describe> = 'more';
  const { size, url } = await storage.open((sofar) => (said = describe(sofar)) !== 'more' || sofar.length >= HEAD);
  const film = typeof said === 'object' ? (said as Film) : null;
  const type = film ? `${kind}/mp4; codecs="${film.codecs}"` : '';
  const plays = film && size > film.start && maker()?.isTypeSupported(type) && (await storage.givesParts());
  return { film: plays ? film : null, type, size, url };
}

const CHUNK = 1024 * 1024;
/** Seconds held ahead while it plays, while it stands still, and behind. */
const AHEAD = 40;
const RESTING = 6;
const BEHIND = 30;

/** Plays `film` in `el` until `ended`. Resolves then; rejects when it cannot go on. */
export async function playPieces(el: HTMLMediaElement, storage: AtStorage, { film, type, size }: { film: Film; type: string; size: number }, ended: AbortSignal): Promise<void> {
  const media = new (maker()!)();
  const address = URL.createObjectURL(media);
  // Without this an iPhone does not take what is given in pieces.
  el.disableRemotePlayback = true;
  el.src = address;
  const on = (target: EventTarget, type: string, signal: AbortSignal) =>
    new Promise<void>((done, stop) => {
      signal.throwIfAborted();
      const end = () => stop(signal.reason);
      signal.addEventListener('abort', end, { once: true });
      target.addEventListener(type, () => (signal.removeEventListener('abort', end), done()), { once: true, signal });
    });
  const fatal = new AbortController();
  const over = AbortSignal.any([ended, fatal.signal]);
  let seeking = new AbortController();

  try {
    if (media.readyState !== 'open') await on(media, 'sourceopen', over);
    URL.revokeObjectURL(address);
    const buffer = media.addSourceBuffer(type);
    const idle = async () => {
      while (buffer.updating) await on(buffer, 'updateend', over);
    };
    const all = (signal: AbortSignal) => (from: number, to: number) => storage.read(from, to, signal);
    const [first] = await piecesFrom(all(over), film, film.start, size, size);
    if (!first) throw new Error('no pieces');
    // A camera may count from when it was switched on.
    buffer.timestampOffset = -first.time;

    /** How far what is being fetched has come, in seconds. */
    let reached = 0;
    const rangeAt = (time: number) => {
      const { buffered } = buffer;
      for (let i = 0; i < buffered.length; i++) if (buffered.start(i) <= time + 0.3 && time < buffered.end(i)) return { from: buffered.start(i), to: buffered.end(i) };
    };
    const append = async (bytes: Uint8Array, signal: AbortSignal) => {
      for (;;) {
        await idle();
        signal.throwIfAborted();
        // What was watched a while ago is let go of, so that a long film fits.
        const { buffered } = buffer;
        const old = Math.min(el.currentTime - BEHIND, buffered.length ? buffered.end(buffered.length - 1) : 0);
        if (buffered.length && old - buffered.start(0) > BEHIND) {
          buffer.remove(0, old);
          await idle();
          signal.throwIfAborted();
        }
        try {
          buffer.appendBuffer(bytes as BufferSource);
          return await idle();
        } catch (e) {
          if (!(e instanceof DOMException && e.name === 'QuotaExceededError')) throw e;
          // Full: all that was watched goes, and the rest waits for more to be.
          const seen = el.currentTime - 1;
          if (buffer.buffered.length && buffer.buffered.start(0) < seen) buffer.remove(0, seen);
          else await pause(500);
        }
      }
    };
    const wanted = () => media.streaming !== false && reached - el.currentTime < (el.paused ? RESTING : AHEAD * Math.max(1, el.playbackRate));
    const more = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      while (!wanted()) {
        await pause(250);
        signal.throwIfAborted();
      }
    };
    /** Fetches from `piece` on, a stretch at a time, as far ahead as is wanted. */
    const fetchFrom = async (piece: Piece, signal: AbortSignal) => {
      reached = piece.time - first.time;
      for (let at = piece.at; at < size; at += CHUNK) {
        await more(signal);
        await append(await storage.read(at, Math.min(size, at + CHUNK), signal), signal);
        reached = rangeAt(reached)?.to ?? reached;
      }
      if (media.readyState === 'open') media.endOfStream();
    };
    const start = (work: (signal: AbortSignal) => Promise<void>) => {
      seeking.abort();
      const now = (seeking = new AbortController());
      work(AbortSignal.any([over, now.signal])).catch((e: unknown) => {
        if (!now.signal.aborted && !over.aborted) fatal.abort(e);
      });
    };

    await append(await storage.read(0, film.start, over), over);
    // It sets the length to none by itself where the film says none.
    const length = film.duration ?? (await lengthOf(all(over), film, first, size));
    if (length) media.duration = length;
    el.addEventListener(
      'seeking',
      () => {
        const time = el.currentTime;
        const held = rangeAt(time);
        // Already here, and what is being fetched goes on from it.
        if (held && held.to >= reached - 0.3 && time <= reached) return;
        // Nothing of what is here counts from now on, should another moment be asked for meanwhile.
        reached = -Infinity;
        start(async (signal) => {
          // A hand that drags along the film asks for many moments.
          await pause(120);
          signal.throwIfAborted();
          const piece = await pieceAtTime(all(signal), film, first, time, length, size);
          await idle();
          signal.throwIfAborted();
          // Opens it again if it had ended; then what is left of a half-read piece is forgotten, and what is held.
          if (media.readyState === 'ended') buffer.timestampOffset = -first.time;
          buffer.abort();
          buffer.remove(0, Infinity);
          await fetchFrom(piece, signal);
        });
      },
      { signal: over },
    );
    start((signal) => fetchFrom(first, signal));
    await on(ended, 'abort', over).catch(() => {});
    if (fatal.signal.aborted && !ended.aborted) throw fatal.signal.reason;
  } finally {
    fatal.abort();
    seeking.abort();
    URL.revokeObjectURL(address);
  }
}
