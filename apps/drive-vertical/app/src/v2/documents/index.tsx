import { FileDrafts } from './drafts';
import { DocumentIcon, Spaces, displayDate } from './display';
import { useState, type ReactNode } from 'react';
import { Folder } from 'lucide-react';
import { ROOT_FOLDER_ID as root } from '../../api';
import { betterName, originalName, betterNameSource } from '../../names';
import { FileView } from './file';
import { reads, useRead, type SectionProps, type Space } from '../data';
import type { File } from '../api.generated';
import { navigate, useRoute } from '../route';
import { Empty, Loading, ReadError } from '../ui';
import { Pages } from './pages';
import './style.css';

export const base = '/v2/documents';
export const url = (s: Space, kind = 'folder', id = root) =>
  base + '?' + new URLSearchParams({ space: s.site.slug, [kind]: id });
export function Link({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      onClick={(e) => {
        if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
          e.preventDefault();
          navigate(href);
        }
      }}
    >
      {children}
    </a>
  );
}
export function Names({ file }: { file: File }) {
  const name = betterName(file),
    original = originalName(file);
  return (
    <span className="grow">
      <strong>{name}</strong>
      {name !== original && (
        <small>
          {betterNameSource(file) === 'ai' ? 'Suggested · ' : file.pinned_name ? 'Pinned · ' : ''}
          {original}
        </small>
      )}
      {file.name !== original && file.name !== name && <small>{file.name}</small>}
    </span>
  );
}
export function Row({ space, file }: { space: Space; file: File }) {
  return (
    <Link href={url(space, 'file', file.id)}>
      <span className="row">
        <DocumentIcon name={file.name} />
        <Names file={file} />
        <small>
          {space.site.name}
          <br />
          {displayDate(file.updated_at)}
        </small>
      </span>
    </Link>
  );
}
export function Crumbs({ space, id }: { space: Space; id: string }) {
  const { data } = useRead(space, reads.getFolder({ folderId: id }));
  if (!data) return null;
  return (
    <>
      {id !== root && data.parent_id && data.parent_id !== id && <Crumbs space={space} id={data.parent_id} />} /{' '}
      <Link href={url(space, 'folder', id)}>{id === root ? space.site.name : data.name}</Link>
    </>
  );
}
function Browse({ space, id }: { space: Space; id: string }) {
  const snapshot = useRead(space, reads.getFolder({ folderId: id }));
  const { data, error, loading } = snapshot;
  const [sort, set] = useState('name-asc');
  const order = sort.endsWith('asc') ? 'asc' : 'desc';
  if (!data) return loading ? <Loading /> : <ReadError space={space} name="Folder" error={error} />;
  return (
    <>
      <div className="tools">
        <h2>{id === root ? space.site.name : data.name}</h2>
        <wa-select
          label="Sort by"
          className="wa-visually-hidden-label"
          value={sort}
          onChange={(e) => set((e.currentTarget as HTMLInputElement).value)}
        >
          {['name asc', 'name desc', 'updated_at desc', 'updated_at asc'].map((v, i) => (
            <wa-option key={v} value={v.replace(' ', '-')}>
              {['Name A–Z', 'Name Z–A', 'Newest first', 'Oldest first'][i]}
            </wa-option>
          ))}
        </wa-select>
      </div>
      <ReadError space={space} name="Folder" error={error} />
      <div className="panel" key={sort}>
        <Pages
          label="folders"
          space={space}
          query={reads.listFolders({
            folderId: id,
            limit: 50,
            sort: 'name',
            order: sort.startsWith('name') ? order : 'asc',
          })}
        >
          {(f) => (
            <Link key={f.id} href={url(space, 'folder', f.id)}>
              <span className="row">
                <Folder size={19} />
                {f.name}
              </span>
            </Link>
          )}
        </Pages>
        <Pages
          label="files"
          space={space}
          query={reads.listFolder({
            folderId: id,
            limit: 50,
            sort: sort.startsWith('name') ? 'name' : 'updated_at',
            order,
          })}
        >
          {(f) => <Row key={f.id} space={space} file={f} />}
        </Pages>
      </div>
    </>
  );
}
function Open({ space, id }: { space: Space; id: string }) {
  const { data, error, loading } = useRead(space, reads.getFile({ fileId: id }));
  return (
    <>
      {loading && <Loading />}
      <ReadError space={space} error={error} name="File" />
      {data && (
        <>
          <nav>
            <Crumbs space={space} id={data.file.folder_id} />
          </nav>
          <h2>
            <Names file={data.file} />
          </h2>
          <FileView space={space} {...data} />
        </>
      )}
    </>
  );
}
export default function Documents(props: SectionProps) {
  return (
    <FileDrafts>
      <DocumentRoute {...props} />
    </FileDrafts>
  );
}
function DocumentRoute(props: SectionProps) {
  const { query } = useRoute();
  const space = props.visible.find((s) => s.site.slug === query.get('space')),
    file = query.get('file'),
    folder = query.get('folder') || root;
  return (
    <section className="documents">
      {!query.has('space') ? (
        <Spaces {...props} />
      ) : (
        <>
          <nav>
            <Link href={base}>Documents</Link>
            {space && !file && <Crumbs space={space} id={folder} />}
          </nav>
          {!space ? (
            <Empty>Space unavailable in this view</Empty>
          ) : file ? (
            <Open key={url(space, 'file', file)} space={space} id={file} />
          ) : (
            <Browse key={url(space, 'folder', folder)} space={space} id={folder} />
          )}
        </>
      )}
    </section>
  );
}
