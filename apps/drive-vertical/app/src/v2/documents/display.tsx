import { Fragment, useEffect } from 'react';
import { ROOT_FOLDER_ID } from '../../api';
import { FileSpreadsheet, Folder, Cloud, ChevronRight, type LucideIcon } from 'lucide-react';
import { FILE_KIND_COLOR, kindForName } from '../../items';
import { KIND_ICON } from '../../file-icon';
import { shortDate, formatTime, localDateOf } from '../../schedule-dates';
import { reads, useReads, type SectionProps } from '../data';
import { Empty, Loading, ReadError } from '../ui';
import { Link } from './link';
import { remember } from './known';
import { url } from './links';

export const providers: Record<string, string> = {
  'canopy.a3doc': 'a3doc',
  'canopy.s3': 'NAS / S3',
  'canopy.qonto': 'Qonto',
  'canopy.github': 'GitHub',
};
export function displayDate(instant: string) {
  return shortDate(localDateOf(new Date(instant)));
}
export const timestamp = (instant: string) => displayDate(instant) + ' · ' + formatTime(instant);
/** One box for every row's icon, a folder's and a file's, so they line up. */
function ItemIcon({ icon: Icon, className, color }: { icon: LucideIcon; className?: string; color?: string }) {
  return (
    <span className={'item-icon' + (className ? ' ' + className : '')} style={color ? { color } : undefined} aria-hidden>
      <Icon size={22} strokeWidth={1.75} />
    </span>
  );
}
export const FolderIcon = () => <ItemIcon icon={Folder} />;
export function DocumentIcon({ name }: { name: string }) {
  if (/\.(xlsx?|csv|tsv|ods)$/i.test(name)) return <ItemIcon icon={FileSpreadsheet} className="sheet" />;
  const kind = kindForName(name);
  return <ItemIcon icon={KIND_ICON[kind]} color={`hsl(${FILE_KIND_COLOR[kind]})`} />;
}
export function Spaces({ visible }: SectionProps) {
  const sources = useReads(visible, reads.getSource());
  // Start with one bounded page per space. Opening the space provides the full paged list.
  const roots = useReads(
    visible,
    reads.listFolders({ folderId: ROOT_FOLDER_ID, limit: 3, sort: 'name', order: 'asc' }),
  );
  const shared = useReads(visible, reads.listSharedFolders({}));
  useEffect(() => {
    for (const root of roots) if (root.data) remember(root.space, root.data);
  });
  const folders = shared.flatMap((r) =>
    r.error ? [] : (r.data?.folders?.map((folder) => ({ folder, space: r.space })) ?? []),
  );
  return (
    <>
      <h2>Spaces</h2>
      <nav className="places panel" aria-label="Document spaces">
        {!visible.length && <Empty>No spaces in this view</Empty>}
        {sources.map(({ space, data }, index) => {
          const top = roots[index]!;
          const source = data?.source;
          const Icon = source ? Cloud : Folder;
          return (
            <Fragment key={space.site.slug}>
              <Link href={url(space)}>
                <span className="row">
                  <Icon size={20} aria-hidden />
                  <span className="grow">
                    {space.site.name}
                    {source && <small>Mirrors {providers[source.provider] ?? source.provider}</small>}
                  </span>
                  <ChevronRight size={16} aria-hidden />
                </span>
              </Link>
              {top.loading && (
                <div className="top-folders">
                  <Loading as="text">Loading folders…</Loading>
                </div>
              )}
              {!top.error && !!top.data?.length && (
                <div className="top-folders">
                  {top.data.map((folder) => (
                    <Link key={folder.id} href={url(space, 'folder', folder.id)}>
                      <Folder size={15} aria-hidden />
                      {folder.name}
                    </Link>
                  ))}
                  {top.hasMore && <Link href={url(space)}>All folders</Link>}
                </div>
              )}
              <ReadError name="Top folders" space={space} error={top.error} />
            </Fragment>
          );
        })}
      </nav>
      {sources.map((r) => (
        <ReadError key={r.space.site.slug} name="Source" space={r.space} error={r.error} />
      ))}
      {shared.map((r) => (
        <ReadError key={r.space.site.slug} name="Shared folders" space={r.space} error={r.error} />
      ))}
      {!!folders.length && (
        <>
          <h2>Shared with you</h2>
          <nav className="panel">
            {folders.map(({ space, folder }) => (
              <Link key={url(space, 'folder', folder.id)} href={url(space, 'folder', folder.id)}>
                <span className="row">
                  <Folder size={19} />
                  <span className="grow">
                    {folder.name}
                    <small>{space.site.name}</small>
                  </span>
                </span>
              </Link>
            ))}
          </nav>
        </>
      )}
    </>
  );
}
