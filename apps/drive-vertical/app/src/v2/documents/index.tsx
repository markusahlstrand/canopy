import { FileDrafts } from './drafts';
import { DocumentIcon, Spaces, displayDate } from './display';
import { Access } from './access';
import { SourceNote } from './source';
import { useEffect, useState, type ReactNode } from 'react';
import { Folder } from 'lucide-react';
import { ROOT_FOLDER_ID as root } from '../../api';
import { betterName, originalName, betterNameSource } from '../../names';
import { FileView } from './file';
import { reads, useRead, useReads, type SectionProps, type Space } from '../data';
import type { File } from '../api.generated';
import { navigate, useRoute } from '../route';
import { Empty, Loading, Pending, ReadError } from '../ui';
import { Pages } from './pages';
import { Actions } from './actions';
import { Upload, Uploads } from './uploads';
import './style.css';

import { base, url } from './links';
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
  const source = useRead(space, reads.getSource());
  const snapshot = useRead(space, reads.getFolder({ folderId: id }));
  const { data, error, loading } = snapshot;
  const [sort, set] = useState('name-asc');
  const order = sort.endsWith('asc') ? 'asc' : 'desc';
  if (!data) return loading ? <Loading as="rows">Loading folder…</Loading> : <ReadError space={space} name="Folder" error={error} />;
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
      <SourceNote space={space} info={source.data} writable={data.canWrite} />
      <Access space={space} id={id} />
      <ReadError name="Source" space={space} error={source.error} />
      {!error && !source.error && source.data && (
        <>
          {source.data.source === null && (data.canWrite || id === root) && <Actions item={data} space={space} />}
          {data.canWrite && (source.data.source === null || source.data.source?.canUpload) && (
            <Upload space={space} id={id} path={data.path} connection={source.data.source} />
          )}
        </>
      )}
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
      {loading && <Loading as="detail">Loading document…</Loading>}
      <ReadError space={space} error={error} name="File" />
      {data && (
        <>
          <nav>
            <Crumbs space={space} id={data.file.folder_id} />
          </nav>
          <h2>
            <Names file={data.file} />
          </h2>
          <FileView space={space} {...data} canWrite={data.canWrite && !error} />
        </>
      )}
    </>
  );
}
function Start(props: SectionProps) {
  const term = useRoute().query.get('q')?.trim() ?? '';
  const [text, set] = useState(term);
  useEffect(() => set(term), [term]);
  const results = useReads(term.length >= 2 ? props.visible : [], reads.search({ term }));
  const hits = results.flatMap(({ data, space, error }) =>
    error ? [] : (data?.hits.map((file) => ({ file, space })) ?? []),
  );
  return (
    <>
      <form
        className="tools"
        onSubmit={(e) => {
          e.preventDefault();
          navigate(text.trim() ? base + '?' + new URLSearchParams({ q: text.trim() }) : base);
        }}
      >
        <input
          className="grow"
          aria-label="Search documents"
          placeholder="Search visible spaces"
          value={text}
          onChange={(e) => set(e.target.value)}
        />
        <wa-button
          disabled={text.trim().length < 2}
          onClick={() => navigate(base + '?' + new URLSearchParams({ q: text.trim() }))}
        >
          Search
        </wa-button>
        {term && <Link href={base}>Spaces</Link>}
      </form>
      {(text.trim().length === 1 || term.length === 1) && (
        <small role="status">Enter at least two characters to search.</small>
      )}
      {term.length < 2 ? (
        <Spaces {...props} />
      ) : (
        <>
          <h2>Results for “{term}”</h2>
          {results.map((r) => (
            <ReadError key={r.space.site.slug} space={r.space} name="Search" error={r.error} />
          ))}
          {!hits.length && !results.some((r) => r.loading) && results.some((r) => r.data && !r.error) && (
            <Empty>No matching documents</Empty>
          )}
          <div className="panel">
            {hits.map(({ file, space }) => (
              <Row key={url(space, 'file', file.id)} space={space} file={file} />
            ))}
          </div>
          <Pending of={results} empty={!hits.length} as="rows">
            Searching documents…
          </Pending>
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
      <Uploads visible={props.visible}>
        {!query.has('space') ? (
          <Start {...props} />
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
      </Uploads>
    </section>
  );
}
