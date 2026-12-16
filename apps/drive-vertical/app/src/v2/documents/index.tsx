import { Access } from './access';
import { SourceNote } from './source';
import { useEffect, useState, type ReactNode } from 'react';
import { Folder, FileText } from 'lucide-react';
import { ROOT_FOLDER_ID as root } from '../../api';
import { betterName, originalName, betterNameSource } from '../../names';
import { FileView } from './file';
import { reads, useActive, useRead, useReads, type SectionProps, type Space, type Result } from '../data';
import type { File } from '../api.generated';
import { navigate, useRoute } from '../route';
import { Empty, Loading, ReadError } from '../ui';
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
        <FileText size={19} />
        <Names file={file} />
        <small>
          {space.site.name}
          <br />
          {new Date(file.updated_at).toLocaleDateString()}
        </small>
      </span>
    </Link>
  );
}
const newest = (a: File, b: File) => b.updated_at.localeCompare(a.updated_at);
function Recent({ visible }: SectionProps) {
  const active = useActive();
  const [results, set] = useState(new Map<Space, Result<File[]>>());
  const key = JSON.stringify(visible.map((s) => s.site.slug));
  useEffect(() => {
    if (!active) return;
    let live = true;
    set(new Map());
    const stop = visible.map((space) => {
      let generation = 0;
      return space.watch(reads.getFolder({ folderId: root }), ({ error }) => {
        const ticket = ++generation;
        async function recent() {
          const client = space.client();
          let files: File[] = [],
            after: string | undefined;
          do {
            const page = await client.listSubtreeFiles({ folderId: root, ...(after ? { after } : {}) });
            files = files.concat(page.entries).sort(newest).slice(0, 20);
            after = page.next ?? undefined;
          } while (after && live && ticket === generation);
          return files;
        }
        const land = (result: Result<File[]>) => {
          if (live && ticket === generation) set((old) => new Map(old).set(space, result));
        };
        if (error) return land({ space, error, loading: false });
        void recent().then(
          (data) => land({ space, data, loading: false }),
          (e) => land({ space, error: e.message, loading: false }),
        );
      });
    });
    return () => {
      live = false;
      stop.forEach((off) => off());
    };
  }, [key, active]);
  const files = visible
    .flatMap((space) => results.get(space)?.data?.map((file) => ({ space, file })) ?? [])
    .sort((a, b) => newest(a.file, b.file))
    .slice(0, 20);
  return (
    <>
      <h2>Spaces</h2>
      <nav className="places">
        {visible.map((s) => (
          <Link key={s.site.slug} href={url(s)}>
            <Folder size={18} />
            {s.site.name}
          </Link>
        ))}
      </nav>
      <h2>Recent files</h2>
      <div className="panel">
        {visible.map((space) => (
          <ReadError key={space.site.slug} space={space} name="Recent files" error={results.get(space)?.error} />
        ))}
        {files.map(({ space, file }) => (
          <Row key={url(space, 'file', file.id)} space={space} file={file} />
        ))}
        {visible.some((s) => !results.has(s)) ? <Loading /> : !files.length && <Empty>No recent files</Empty>}
      </div>
    </>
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
      <SourceNote space={space} info={source.data} writable={data.canWrite} />
      <Access space={space} id={id} />
      <ReadError name="Source" space={space} error={source.error} />
      {data.canWrite && !error && !source.error && source.data && (
        <>
          {source.data.source === null && <Actions item={data} space={space} />}
          {(source.data.source === null || source.data.source?.canUpload) && (
            <Upload space={space} id={id} path={data.path} connection={source.data.source?.connectionId} />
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
          <FileView space={space} {...data} canWrite={data.canWrite && !error} />
        </>
      )}
    </>
  );
}
function Start(props: SectionProps) {
  const term = useRoute().query.get('q') ?? '';
  const [text, set] = useState(term);
  useEffect(() => set(term), [term]);
  const results = useReads(term ? props.visible : [], reads.search({ term }));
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
          disabled={!text.trim()}
          onClick={() => navigate(base + '?' + new URLSearchParams({ q: text.trim() }))}
        >
          Search
        </wa-button>
        {term && <Link href={base}>Recent</Link>}
      </form>
      {!term ? (
        <Recent {...props} />
      ) : (
        <>
          <h2>Results for “{term}”</h2>
          {results.map((r) => (
            <ReadError key={r.space.site.slug} space={r.space} name="Search" error={r.error} />
          ))}
          {results.some((r) => r.loading) ? <Loading /> : !hits.length && <Empty>No matching documents</Empty>}
          <div className="panel">
            {hits.map(({ file, space }) => (
              <Row key={url(space, 'file', file.id)} space={space} file={file} />
            ))}
          </div>
        </>
      )}
    </>
  );
}
export default function Documents(props: SectionProps) {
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
