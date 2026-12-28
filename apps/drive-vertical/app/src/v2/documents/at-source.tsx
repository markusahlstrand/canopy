import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { connectorOf } from '../../source-abilities';
import { openAtSourceUrl } from '../../api';
import { useRead, reads, type Space } from '../data';
import type { File } from '../api.generated';
import { failureOf, sourceKind, whereToResume, type Failure, type Place } from './source-media';

type Props = { space: Space; file: File };

/**
 * A document Canopy holds no copy of: too large to go through it, or outside the folders it copies. It is shown
 * from the space's own storage, which the browser is sent to with a link good for a minute.
 */
export function AtSource({ space, file }: Props) {
  const asked = useRead(space, reads.getSource());
  const provider = asked.data?.source?.provider;
  if (!asked.data && asked.loading) return null;
  if (!provider || !connectorOf(provider).opens) return <p className="doc-message">No stored content available.</p>;
  return <Opened key={file.id} space={space} file={file} />;
}

function Opened({ space, file }: Props) {
  const [failure, fail] = useState<Failure>();
  const [round, again] = useState(0);
  const kind = sourceKind(file.name);
  const site = space.site.slug;
  const failed = () => void whyNot(openAtSourceUrl(file.id, { site, inline: true })).then(fail);
  const shown = { url: openAtSourceUrl(file.id, { site, inline: true, round }), name: file.name, failed };
  const retry = () => {
    fail(undefined);
    again((n) => n + 1);
  };
  return (
    <div className="panel preview at-source">
      {failure ? (
        <p role="alert">
          {failure.why}{' '}
          {failure.again && (
            <wa-button size="small" appearance="outlined" onClick={retry}>
              Try again
            </wa-button>
          )}
        </p>
      ) : kind === 'video' || kind === 'audio' ? (
        <Media key={round} as={kind} {...shown} />
      ) : kind === 'image' ? (
        <img key={round} src={shown.url} alt={file.name} onError={failed} />
      ) : (
        <p>Canopy holds no copy of this document, so it is not shown here. It opens from your storage.</p>
      )}
      {failure?.at !== 'storage' && (
        <p className="at-source-links">
          {(kind === 'pdf' || kind === 'image') && (
            <a href={openAtSourceUrl(file.id, { site, inline: true })} target="_blank" rel="noreferrer">
              Open in a new tab
            </a>
          )}
          <a href={openAtSourceUrl(file.id, { site })}>Download</a>
        </p>
      )}
    </div>
  );
}

/** Asks for a link once more, only to be told why there is none: an element that fails to load says nothing. */
async function whyNot(url: string): Promise<Failure> {
  try {
    // boundary-lint-allow R14 the open route is the platform's own mount (`mountSourceItemOpen`), not an operation the generated client has: it answers a redirect to the storage
    const response = await fetch(url, { credentials: 'same-origin', redirect: 'manual' });
    // boundary-lint-end R14
    if (response.type === 'opaqueredirect' || response.ok) return failureOf(null);
    return failureOf({ status: response.status, ...((await response.json().catch(() => ({}))) as object) });
  } catch {
    return failureOf({ status: 0 });
  }
}

/**
 * Plays a film or a sound from the storage. A link is good for a minute, and a player asks for more of a long film
 * the whole time it runs: once the link is spent it stops with an error. It is then given a new one, and goes on
 * from where it was, in full screen too.
 */
function Media({ as, url, name, failed }: { as: 'video' | 'audio'; url: string; name: string; failed: () => void }) {
  const [link, renew] = useState(0);
  const place = useRef<Place | undefined>(undefined);
  const last = useRef<number | undefined>(undefined);
  const loaded = useRef(false);
  const element = useRef<HTMLMediaElement | null>(null);
  // A document that is closed leaves no film running on.
  useEffect(() => () => element.current?.pause(), []);
  const onError = (e: SyntheticEvent<HTMLMediaElement>) => {
    const el = e.currentTarget;
    const next = whereToResume({ loaded: loaded.current, time: el.currentTime, playing: !el.paused && !el.ended, rate: el.playbackRate }, last.current);
    if (!next) return failed();
    place.current = next;
    last.current = next.time;
    loaded.current = false;
    renew((n) => n + 1);
  };
  const onLoadedMetadata = (e: SyntheticEvent<HTMLMediaElement>) => {
    const el = e.currentTarget;
    loaded.current = true;
    const from = place.current;
    place.current = undefined;
    if (!from) return;
    el.currentTime = from.time;
    el.playbackRate = from.rate;
    // Refused where the browser wants a press first: the film then stands where it was.
    if (from.playing) void el.play().catch(() => {});
  };
  const props = {
    controls: true,
    preload: 'metadata',
    'aria-label': name,
    // The number makes it another address, so that a new link is asked for. A phone shows no picture of a film
    // before it plays unless it is asked for a moment in it.
    src: `${url}${link ? `&link=${link}` : ''}${as === 'video' ? '#t=0.001' : ''}`,
    onError,
    onLoadedMetadata,
  } as const;
  return as === 'video' ? (
    <video ref={(el) => void (element.current = el)} playsInline {...props} />
  ) : (
    <audio ref={(el) => void (element.current = el)} {...props} />
  );
}
