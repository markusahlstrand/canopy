import { useEffect, useState, type CSSProperties } from 'react';
import type { ReadOf } from '@substrat-run/app-client';
import { Folder } from 'lucide-react';
import { isSealed } from '@canopy/scope-drive/spec/model';
import { versionContentUrl } from '../../api';
import { shownName, useNameMode } from '../../names';
import { addDays, formatTime, localDateOf } from '../../schedule-dates';
import { DocLink, useDocPanel } from '../document-panel/context';
import { reads, useActive, useRead, useReads, type SectionProps, type Space } from '../data';
import type { DriveClient, FileVersion } from '../api.generated';
import { SpaceIcon } from '../settings/space-icon';
import { looksOf } from '../settings/space-changes';
import { accent } from '../space-color';
import { Empty, Loading, ReadError } from '../ui';
import { displayDate, DocumentIcon, providers } from './display';
import { Link } from './link';
import { url } from './links';
import { readOpened, type Opened } from './opened';
import './start.css';

/** As many as fit beside each other on a wide page. */
const CARDS = 4;
/** Enough of each space for the newest of them all together, and for the newest of each. */
const NEWEST = 12;

/** The time of what happened today, and the date of the rest. */
const when = (instant: string | number, day: string) => {
  const at = new Date(instant).toISOString();
  return localDateOf(new Date(at)) === day ? formatTime(at) : displayDate(at);
};
const order = (index: number) => ({ '--i': index }) as CSSProperties;

/** What stands for a document before it is opened: the picture itself, or else a sheet with what is known about it. */
function Sheet({ space, name, version, about }: { space: Space; name: string; version: FileVersion | null; about?: string }) {
  const [broken, setBroken] = useState(false);
  if (version?.source === 'blob' && version.mime.startsWith('image/') && !isSealed(name, version.mime) && !broken)
    return <img src={versionContentUrl(version.file_id, version.id, space.site.slug)} alt="" loading="lazy" onError={() => setBroken(true)} />;
  return (
    <span className="sheet-page">
      <DocumentIcon name={name} mime={version?.mime} />
      {about && <span className="sheet-about">{about}</span>}
    </span>
  );
}
function Card({ space, opened, day, index }: { space: Space; opened: Opened; day: string; index: number }) {
  const { fileId } = opened;
  const mode = useNameMode();
  const target = useDocPanel()?.target;
  const { data, loading } = useRead(space, reads.getFile({ fileId }));
  const details = useRead(space, reads.fileDetails({ fileId }));
  if (loading && !data) return <li className="card" aria-hidden><Loading as="fill" quiet>Loading documents…</Loading></li>;
  // Gone, or no longer this person's to read: nothing is said about it here.
  if (!data?.file || data.file.deleted_at) return null;
  const name = shownName(data.file, mode);
  return (
    <li className="card" style={order(index)}>
      <DocLink space={space} source={{ fileId }} current={target?.space === space.site.slug && target.fileId === fileId}>
        <span className="sheet-box" aria-hidden>
          <Sheet space={space} name={data.file.name} version={data.version} about={details.data?.description || undefined} />
        </span>
        <span className="card-text">
          <strong title={name}>{name}</strong>
          <small>
            {space.site.name} · opened {when(opened.at, day)}
          </small>
        </span>
      </DocLink>
    </li>
  );
}
function PickUp({ visible, day }: SectionProps) {
  const active = useActive();
  const [opened, set] = useState<Opened[]>([]);
  // Chosen when the page is shown, not while it is: the cards do not change places under the pointer.
  const viewer = visible[0]?.viewer;
  useEffect(() => {
    if (active) set([...new Set(visible.map((s) => s.viewer))].flatMap(readOpened).sort((a, b) => b.at - a.at));
  }, [active, viewer]);
  const cards = opened
    .flatMap((o) => {
      const space = visible.find((s) => s.site.slug === o.space);
      return space ? [{ ...o, in: space }] : [];
    })
    .slice(0, CARDS);
  if (!cards.length) return null;
  return (
    <section className="pick-up" aria-labelledby="pick-up">
      <h2 id="pick-up">Pick up again</h2>
      <ul>
        {cards.map((o, i) => (
          <Card key={o.space + ' ' + o.fileId} space={o.in} opened={o} day={day} index={i} />
        ))}
      </ul>
    </section>
  );
}

type Newest = ReturnType<typeof useNewest>;
type Page = Awaited<ReturnType<DriveClient['listRecent']>>;
function useNewest(visible: Space[]) {
  // The generated type promises the entries alone, as for a paged read. This one is not: its page comes as it is.
  const pages = useReads(visible, reads.listRecent({ limit: NEWEST }) as unknown as ReadOf<Page>);
  return pages.map((read) => ({ ...read, data: read.data?.entries }));
}

function SpaceTiles({ visible, day, newest }: SectionProps & { newest: Newest }) {
  const mode = useNameMode();
  const sources = useReads(visible, reads.getSource());
  return (
    <section aria-labelledby="spaces">
      <h2 id="spaces">Spaces</h2>
      {!visible.length && <Empty>No spaces in this view</Empty>}
      <nav className="places" aria-label="Document spaces">
        {visible.map((space, i) => {
          const { icon } = looksOf(space.site);
          // The same color as its dot in the sidebar.
          const color = space.site.color || accent(space.site.slug)['--space-color'];
          const source = sources[i]!.data?.source;
          const { data, loading, error } = newest[i]!;
          const last = data?.[0];
          return (
            <Link key={space.site.slug} href={url(space)}>
              <SpaceIcon icon={icon} color={color} />
              <span className="place-text">
                <span className="place-name">
                  <strong>{space.site.name}</strong>
                  {source && <small>{providers[source.provider] ?? source.provider}</small>}
                </span>
                <small className="place-last">
                  {last ? (
                    <>
                      <span>{shownName(last, mode)}</span> · {when(last.updated_at, day)}
                    </>
                  ) : loading ? (
                    <Loading as="text" quiet>Loading documents…</Loading>
                  ) : error ? null : (
                    'No documents yet'
                  )}
                </small>
              </span>
            </Link>
          );
        })}
      </nav>
      {sources.map((r) => (
        <ReadError key={r.space.site.slug} name="Source" space={r.space} error={r.error} />
      ))}
    </section>
  );
}

/** What a day is called, seen from today. Days further back share a heading. */
export function period(instant: string, day: string) {
  const date = localDateOf(new Date(instant));
  return date >= day ? 'Today' : date === addDays(day, -1) ? 'Yesterday' : date > addDays(day, -7) ? 'Past week' : 'Earlier';
}
function Recent({ day, newest }: { day: string; newest: Newest }) {
  const mode = useNameMode();
  const target = useDocPanel()?.target;
  const files = newest
    .flatMap(({ space, data }) => (data ?? []).map((file) => ({ file, space })))
    .sort((a, b) => Date.parse(b.file.updated_at) - Date.parse(a.file.updated_at))
    .slice(0, NEWEST);
  const loading = newest.some((r) => r.loading);
  const among = files.map(({ file, space }) => ({ fileId: file.id, name: file.name, space: space.site.slug, listed: true }));
  const groups = new Map<string, typeof files>();
  for (const one of files) {
    const name = period(one.file.updated_at, day);
    groups.set(name, [...(groups.get(name) ?? []), one]);
  }
  return (
    <section className="recent" aria-labelledby="recent">
      <h2 id="recent">Recent</h2>
      {/* Together, so rows do not move as each space answers. */}
      {loading && !files.length ? (
        <Loading as="table" rows={6}>Loading documents…</Loading>
      ) : !files.length ? (
        !newest.some((r) => r.error) && <Empty>Documents you add appear here.</Empty>
      ) : (
        [...groups].map(([name, rows]) => (
          <div key={name}>
            <h3>{name}</h3>
            {rows.map(({ file, space }) => (
              <div className="item" key={space.site.slug + ' ' + file.id}>
                <div className="item-name">
                  <DocLink
                    space={space}
                    source={{ fileId: file.id, name: file.name, listed: true }}
                    sources={among}
                    current={target?.space === space.site.slug && target.fileId === file.id}
                  >
                    <DocumentIcon name={file.name} mime={file.mime} />
                    <span className="grow">{shownName(file, mode)}</span>
                  </DocLink>
                </div>
                <div className="recent-space">{space.site.name}</div>
                <div className="item-when">{when(file.updated_at, day)}</div>
              </div>
            ))}
          </div>
        ))
      )}
      {newest.map((r) => (
        <ReadError key={r.space.site.slug} name="Recent documents" space={r.space} error={r.error} />
      ))}
    </section>
  );
}
function Shared({ visible }: SectionProps) {
  const shared = useReads(visible, reads.listSharedFolders({}));
  const folders = shared.flatMap((r) => (r.error ? [] : (r.data?.folders?.map((folder) => ({ folder, space: r.space })) ?? [])));
  return (
    <>
      {shared.map((r) => (
        <ReadError key={r.space.site.slug} name="Shared folders" space={r.space} error={r.error} />
      ))}
      {!!folders.length && (
        <section aria-labelledby="shared">
          <h2 id="shared">Shared with you</h2>
          <nav className="panel" aria-label="Shared folders">
            {folders.map(({ space, folder }) => (
              <Link key={url(space, 'folder', folder.id)} href={url(space, 'folder', folder.id)}>
                <span className="row">
                  <Folder size={19} aria-hidden />
                  <span className="grow">
                    {folder.name}
                    <small>{space.site.name}</small>
                  </span>
                </span>
              </Link>
            ))}
          </nav>
        </section>
      )}
    </>
  );
}

/** Documents, before a space is chosen: what was open last, the spaces, and what is new in all of them. */
export function StartPage(props: SectionProps) {
  const newest = useNewest(props.visible);
  return (
    <div className="docs-start">
      <PickUp {...props} />
      <SpaceTiles {...props} newest={newest} />
      <Recent day={props.day} newest={newest} />
      <Shared {...props} />
    </div>
  );
}
