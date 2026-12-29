import { useCallback, useEffect, useRef, useState } from 'react';
import { Loading } from '../../ui';
import type { ViewerProps } from './types';
import './video.css';

/** Nothing more of the film by then is said, though it may still come. A browser itself tries on without a word. */
const SLOW = 15_000;
/** `MediaError.code`: the film came and could not be read; or it was refused at once, or never came. */
const [DECODE, NOT_SUPPORTED] = [3, 4];
type Trouble = 'format' | 'away';

/** Whether anything answers at `url`. Another site's answer cannot be read, only that there was one. */
async function answers(url: string): Promise<boolean> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), SLOW);
  try {
    const response = await fetch(url, { mode: 'no-cors', cache: 'no-store', referrerPolicy: 'no-referrer', signal: stop.signal });
    return response.type === 'opaque' || response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

/**
 * The browser's own player. It asks for the parts it needs (`Range`), so a long film starts at once and a jump costs
 * only what is there. An address that runs out, or a line that drops, is taken up again at the same place.
 */
export default function VideoViewer({ file, url, renew }: ViewerProps) {
  const video = useRef<HTMLVideoElement>(null);
  const [source, setSource] = useState({ url, turn: 0 });
  /** `waiting`: it was playing, and has nothing to go on with. */
  const [state, setState] = useState<'loading' | 'waiting' | 'slow' | 'ready' | Trouble>('loading');
  const [silent, noPicture] = useState(false);
  /** Where the person is in the film, whatever becomes of the element's own clock. */
  const place = useRef({ at: 0, playing: false, speed: 1 });
  /** Where it was taken up again by itself. Not twice at one place. */
  const resumed = useRef(-1);
  const gone = useRef(false);
  const renewing = useRef(false);
  /**
   * The address is set here and not in the markup: React makes the element some time before the page has it, and a
   * film already in the browser's cache would have said all it says by then, to nobody.
   */
  const attach = useCallback(
    (film: HTMLVideoElement) => {
      video.current = film;
      // A phone shows no picture of it before it plays unless it is asked for a moment in it.
      if (!renewing.current) film.src = source.url + '#t=0.001';
      return () => {
        video.current = null;
        // Or it goes on fetching after it is gone from the page.
        film.removeAttribute('src');
        film.load();
      };
    },
    [source],
  );
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);
  useEffect(() => {
    if (state !== 'loading' && state !== 'waiting') return;
    const timer = setTimeout(() => setState('slow'), SLOW);
    return () => clearTimeout(timer);
  }, [state, source]);

  const again = async () => {
    setState('loading');
    renewing.current = true;
    const next = renew ? await renew().catch(() => undefined) : url;
    renewing.current = false;
    if (gone.current) return;
    if (next) setSource((was) => ({ url: next, turn: was.turn + 1 }));
    else setState('away');
  };
  const broke = async () => {
    const code = video.current?.error?.code;
    if (code === DECODE) return setState('format');
    const { at } = place.current;
    if (resumed.current < 0 || Math.abs(at - resumed.current) > 1) {
      resumed.current = at;
      return again();
    }
    // Refused twice: a film no browser part can read looks the same as one that never came.
    const there = await answers(source.url);
    if (!gone.current) setState(there && code === NOT_SUPPORTED ? 'format' : 'away');
  };

  const trouble = state === 'format' || state === 'away';
  const wants = () => setState((was) => (was === 'ready' ? 'waiting' : was));
  /** Only what `wants` began: a film being fetched is ready when it says how long it is. */
  const fed = () => setState((was) => (was === 'waiting' || (was === 'slow' && !!video.current?.readyState) ? 'ready' : was));
  const tryAgain = (
    <wa-button
      size="small"
      appearance="outlined"
      onClick={() => {
        resumed.current = -1;
        void again();
      }}
    >
      Try again
    </wa-button>
  );
  return (
    <div className="video-viewer" aria-busy={!trouble && state !== 'ready'}>
      {state === 'format' && (
        <p role="alert">
          This browser could not play the video. It may be of a kind it does not know, such as HEVC.{' '}
          <a href={source.url} download={file.name} rel="noreferrer">
            Download it
          </a>{' '}
          to play it in another app.
        </p>
      )}
      {state === 'away' && (
        <p role="alert">
          The video could not be fetched: where it is kept did not answer. {tryAgain}
        </p>
      )}
      {!trouble && (
        <video
          key={source.turn}
          ref={attach}
          aria-label={file.name}
          controls
          playsInline
          preload="metadata"
          onLoadedMetadata={(e) => {
            const film = e.currentTarget;
            const { at, playing, speed } = place.current;
            noPicture(!film.videoWidth);
            film.playbackRate = speed;
            if (at) film.currentTime = at;
            // Refused where the browser wants a press first: the film then stands still at its place.
            if (playing) void film.play().catch(() => {});
            setState('ready');
          }}
          onPlay={() => (place.current.playing = true)}
          // A film that breaks off is paused by the browser too, and is not one the person paused.
          onPause={(e) => !e.currentTarget.error && (place.current.playing = false)}
          onRateChange={(e) => (place.current.speed = e.currentTarget.playbackRate)}
          onSeeking={(e) => {
            place.current.at = e.currentTarget.currentTime;
            wants();
          }}
          onWaiting={wants}
          onSeeked={fed}
          onPlaying={fed}
          onCanPlay={fed}
          onTimeUpdate={(e) => e.currentTarget.readyState > 0 && (place.current.at = e.currentTarget.currentTime)}
          onError={() => void broke()}
        />
      )}
      {state === 'loading' && (
        <div className="video-wait">
          <Loading>Loading video…</Loading>
        </div>
      )}
      {state === 'slow' && <p role="status">Where the video is kept is slow to answer. Still waiting. {tryAgain}</p>}
      {silent && state === 'ready' && (
        <p role="status">
          This browser finds no picture in the video, only its sound. The picture may be of a kind it does not know, such as HEVC.{' '}
          <a href={source.url} download={file.name} rel="noreferrer">
            Download it
          </a>{' '}
          to see it in another app.
        </p>
      )}
    </div>
  );
}
