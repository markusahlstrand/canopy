import { Fragment, lazy, useEffect, useRef, useState, type ReactNode } from 'react';
import { isSealed } from '@canopy/scope-drive/spec/model';
import { fetched } from '../../updated';
import { connectorOf } from '../../source-abilities';
import { openAtSourceUrl } from '../../api';
import { useRead, reads, type Space } from '../data';
import type { File } from '../api.generated';
import { Loading } from '../ui';
import { AtStorage, lookAt, Refused } from './pieces';
import { failureOf, playedAs, sourceKind, type Failure, type Place } from './source-media';
import { Encrypted } from './preview';
import { Guarded, type ViewerProps } from './viewers';
import { streams, useChosen, type OwnViewer } from './viewers/own';
import { Failed, Player } from './viewers/video';

const OwnFrame = lazy(fetched(() => import('./viewers/frame')));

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
  const place = useRef<Place | undefined>(undefined);
  const kind = sourceKind(file.name);
  const site = space.site.slug;
  const named = { name: file.name, mime: playedAs(file.name) ?? '' };
  // One that wants the bytes of a file cannot have those of one Canopy does not hold.
  const { chosen, waiting } = useChosen(space, { id: file.id, ...named }, kind, (v) => !!named.mime && streams(v, named));
  const failed = () => void whyNot(openAtSourceUrl(file.id, { site, inline: true })).then(fail);
  const shown = { url: openAtSourceUrl(file.id, { site, inline: true, round }), name: file.name, failed };
  const refused = (e: unknown) => (e instanceof Refused ? fail(failureOf(e.problem)) : failed());
  const retry = () => {
    fail(undefined);
    again((n) => n + 1);
  };
  const played = (as: 'video' | 'audio') => <Player as={as} {...shown} linked place={place} refused={refused} download={openAtSourceUrl(file.id, { site })} />;
  return (
    <div className="panel preview at-source" data-viewer={chosen ? 'own' : kind}>
      {failure ? (
        <Failed failure={failure} again={retry} />
      ) : kind === 'video' || kind === 'audio' ? (
        waiting ? (
          <Loading as="fill">Loading preview…</Loading>
        ) : chosen ? (
          <ByOwn key={`${round} ${chosen.id} ${chosen.row.updated_at}`} viewer={chosen} as={kind} space={space} file={{ id: file.id, versionId: '', ...named }} url={shown.url} refused={refused} instead={played(kind)} />
        ) : (
          <Fragment key={round}>{played(kind)}</Fragment>
        )
      ) : kind === 'image' ? (
        <img key={round} src={shown.url} alt={file.name} onError={failed} />
      ) : isSealed(file.name) ? (
        <Encrypted />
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

type ByOwnProps = { viewer: OwnViewer; as: 'video' | 'audio'; space: Space; file: ViewerProps['file']; url: string; refused: (e: unknown) => void; /** Canopy's own player. */ instead: ReactNode };
/**
 * Has a player of one's own play it. Its frame is not signed in and cannot open the file itself, so it is given the
 * link the open route leads to, and another each time one is spent. That takes a storage that lets a page read it.
 * A film stored in pieces stays with Canopy's own: a link is no use to a player that does not fetch the pieces itself.
 */
function ByOwn({ viewer, as, space, file, url, refused, instead }: ByOwnProps) {
  const [given, give] = useState<{ url: string } | { why: string }>();
  const storage = useRef<AtStorage | undefined>(undefined);
  useEffect(() => {
    const closed = new AbortController();
    storage.current = new AtStorage((n) => `${url}&link=v${n}`, closed.signal);
    lookAt(storage.current, as).then(
      (found) => closed.signal.aborted || give(found.film ? { why: `This film is stored in many small pieces, which ${viewer.title} cannot play. Canopy’s own player shows it.` } : { url: found.url }),
      (e: unknown) => closed.signal.aborted || (e instanceof Refused ? refused(e) : give({ why: `Your storage gives no link that ${viewer.title} can use. Canopy’s own player shows it.` })),
    );
    return () => closed.abort();
    // Once: it is another one when any of this changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!given) return <Loading as="fill">{`Loading ${viewer.title}…`}</Loading>;
  if ('why' in given)
    return (
      <>
        <p role="status">{given.why}</p>
        {instead}
      </>
    );
  return (
    <Guarded url={file.id + viewer.row.updated_at}>
      <OwnFrame viewer={viewer} space={space} file={file} size={null} url={given.url} renew={async () => (await storage.current!.open()).url} instead={instead} />
    </Guarded>
  );
}

/** Asks for a link once more, only to be told why there is none: an element that fails to load says nothing. */
async function whyNot(url: string): Promise<Failure> {
  try {
    // boundary-lint-allow R14 the open route is the platform's own mount (`mountSourceItemOpen`), not an operation the generated client has: it answers a redirect to the storage
    const response = await fetch(url, { credentials: 'same-origin', redirect: 'manual', signal: AbortSignal.timeout(45_000) });
    // boundary-lint-end R14
    if (response.type === 'opaqueredirect' || response.ok) return failureOf(null);
    return failureOf({ status: response.status, ...((await response.json().catch(() => ({}))) as object) });
  } catch {
    return failureOf({ status: 0 });
  }
}
