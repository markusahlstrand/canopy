import { useEffect, useRef, useState, type ReactNode, type RefObject, type SyntheticEvent } from 'react';
import { Loading } from '../../ui';
import { AtStorage, lookAt, playPieces, Refused } from '../pieces';
import { failureOf, mayBeInPieces, whereToResume, type Failure, type Place } from '../source-media';
import type { ViewerProps } from './types';
import './video.css';

/** Nothing more of the film by then is said, though it may still come. A browser itself tries on without a word. */
const SLOW = 15_000;
/** How long the reason a film failed is asked for, before it is said without. */
const ANSWER = 5_000;

type PlayerProps = {
  as: 'video' | 'audio';
  name: string;
  url: string;
  /** `url` leads to the space's storage by a link good for a minute. Without it `url` stays good. */
  linked?: boolean;
  /** Where to begin, and where it stood when it failed. Kept outside, so that a new try goes on from there. */
  place: RefObject<Place | undefined>;
  failed: () => void;
  /** Canopy, or the storage, would not give the file. */
  refused?: (e: unknown) => void;
  /** Where the whole file is to be had. */
  download: string;
};
/**
 * The browser's own player, for a film or a sound. It asks for the parts it needs, so a long film starts at once and
 * a jump costs only what is there. One that breaks off goes on from where it was, in full screen too: the line
 * dropped, or a link to the storage was spent, as a player asks for more of a long film the whole time it runs. A
 * film stored in pieces is played by `pieces.ts` instead: the browser would go through all of it before it starts,
 * and again for every link.
 */
export function Player({ as, name, url, linked, place, failed, refused, download }: PlayerProps) {
  const [link, renew] = useState(0);
  const last = useRef<number | undefined>(undefined);
  const loaded = useRef(false);
  const element = useRef<HTMLMediaElement | null>(null);
  const inPieces = useRef(false);
  // Given once the element is in the page: a film at hand would otherwise have said all it says before that, to
  // nobody. How one from the storage is stored is looked at first, where it matters.
  const [src, plays] = useState<string>();
  /** What is waited for: the film, or more of it. */
  const [wait, waitFor] = useState<'film' | 'more' | undefined>('film');
  const [slow, setSlow] = useState(false);
  const [silent, noPicture] = useState(false);
  const stands = (el: HTMLMediaElement): Place => ({ time: el.currentTime, playing: !el.paused && !el.ended, rate: el.playbackRate });
  const keep = () => {
    if (element.current && loaded.current) place.current = stands(element.current);
  };

  useEffect(() => {
    const el = element.current;
    const closed = new AbortController();
    if (!linked || !mayBeInPieces(name)) plays(url);
    else if (el) {
      const storage = new AtStorage((round) => `${url}${round ? `&link=p${round}` : ''}`, closed.signal);
      void (async () => {
        try {
          const found = await lookAt(storage, as);
          closed.signal.throwIfAborted();
          if (!found.film) return plays(found.url);
          inPieces.current = true;
          await playPieces(el, storage, { ...found, film: found.film }, closed.signal);
        } catch (e) {
          if (closed.signal.aborted) return;
          keep();
          // A storage that lets no page read it may still show the browser a film.
          if (e instanceof Refused || inPieces.current) (refused ?? failed)(e);
          else plays(url);
        }
      })();
    }
    // A document that is closed leaves no film running on, and none being fetched.
    return () => {
      closed.abort();
      el?.pause();
      el?.removeAttribute('src');
      el?.load();
    };
    // Once for each player: it is another one when any of this changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The same address again is no change to the element.
  useEffect(() => {
    if (link && !linked) element.current?.load();
  }, [link, linked]);
  useEffect(() => {
    setSlow(false);
    if (!wait) return;
    const timer = setTimeout(() => setSlow(true), SLOW);
    return () => clearTimeout(timer);
  }, [wait, link]);

  const goOn = () => {
    loaded.current = false;
    waitFor('film');
    renew((n) => n + 1);
  };
  const onError = (e: SyntheticEvent<HTMLMediaElement>) => {
    const now = stands(e.currentTarget);
    const next = inPieces.current ? null : whereToResume({ loaded: loaded.current, ...now }, last.current);
    keep();
    if (!next) return failed();
    last.current = next.time;
    goOn();
  };
  const begin = (e: SyntheticEvent<HTMLMediaElement>) => {
    const el = e.currentTarget;
    if (loaded.current) return;
    loaded.current = true;
    waitFor(undefined);
    noPicture(as === 'video' && !(el as HTMLVideoElement).videoWidth);
    const from = place.current;
    place.current = undefined;
    if (!from) return;
    el.currentTime = from.time;
    el.playbackRate = from.rate;
    // Refused where the browser wants a press first: the film then stands where it was.
    if (from.playing) void el.play().catch(() => {});
  };
  const more = () => loaded.current && waitFor('more');
  const fed = () => loaded.current && waitFor(undefined);
  const props = {
    controls: true,
    preload: 'metadata',
    'aria-label': name,
    // The number makes it another address, so that a new link is asked for. A phone shows no picture of a film
    // before it plays unless it is asked for a moment in it.
    ...(src && { src: `${link && linked ? `${url}&link=${link}` : src}${as === 'video' ? '#t=0.001' : ''}` }),
    onError,
    onLoadedMetadata: (e: SyntheticEvent<HTMLMediaElement>) => !inPieces.current && begin(e),
    // One in pieces can go to a moment from its first piece on.
    onLoadedData: begin,
    onWaiting: more,
    onSeeking: more,
    onSeeked: fed,
    onPlaying: fed,
    onCanPlay: fed,
    // The browser fetches no more until it is played.
    onSuspend: () => waitFor((was) => (was === 'film' ? undefined : was)),
  } as const;
  return (
    <div className="player" aria-busy={!!wait}>
      {as === 'video' ? (
        <video ref={(el) => void (element.current = el)} playsInline {...props} />
      ) : (
        <audio ref={(el) => void (element.current = el)} {...props} />
      )}
      {wait === 'film' && !slow && as === 'video' && (
        <div className="player-wait">
          <Loading>Loading video…</Loading>
        </div>
      )}
      {wait && slow && (
        <p role="status">
          Where this is kept is slow to answer. Still waiting.{' '}
          {src && (
            <wa-button
              size="small"
              appearance="outlined"
              onClick={() => {
                keep();
                last.current = undefined;
                goOn();
              }}
            >
              Try again
            </wa-button>
          )}
        </p>
      )}
      {silent && !wait && (
        <p role="status">
          Your browser finds no picture in this film, only its sound. The picture may be of a kind it does not play.{' '}
          <a href={download} download={name}>
            Download it
          </a>{' '}
          to open it in another program.
        </p>
      )}
    </div>
  );
}

/** Why a document is not shown, with a new try where that can help. */
export function Failed({ failure, again, children }: { failure: Failure; again: () => void; children?: ReactNode }) {
  return (
    <p role="alert">
      {failure.why}{' '}
      {failure.again && (
        <wa-button size="small" appearance="outlined" onClick={again}>
          Try again
        </wa-button>
      )}
      {children}
    </p>
  );
}

const AWAY: Failure = { why: 'The film could not be fetched. Check your connection and try again.', again: true, at: 'storage' };

/** A film Canopy holds. One that is only in the space's own storage is played by `at-source.tsx`. */
export function VideoViewer({ file, url }: ViewerProps) {
  const [failure, fail] = useState<Failure>();
  const place = useRef<Place | undefined>(undefined);
  // An element that fails to load says nothing of why: whether the file is to be had is asked once more.
  const failed = async () => {
    const stop = new AbortController();
    const late = setTimeout(() => stop.abort(), ANSWER);
    const response = await fetch(url, { signal: stop.signal }).catch(() => undefined);
    clearTimeout(late);
    stop.abort();
    fail(response?.ok ? failureOf(null) : AWAY);
  };
  if (!failure) return <Player as="video" name={file.name} url={url} place={place} failed={() => void failed()} download={url} />;
  return (
    <Failed failure={failure} again={() => fail(undefined)}>
      {failure.at === 'browser' && (
        <>
          {' '}
          <a href={url} download={file.name}>
            Download
          </a>
        </>
      )}
    </Failed>
  );
}
