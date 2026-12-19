import { FileDrafts } from './drafts';
import { DocumentIcon, Spaces, displayDate } from './display';
import { SourceNote } from './source';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Folder } from 'lucide-react';
import { ROOT_FOLDER_ID as root } from '../../api';
import { betterName, originalName, betterNameSource, NameModeContext, useNameMode, type NameMode } from '../../names';
import { readViewPreferences, watchViewPreferences } from '../../view-preferences';
import { FileView } from './file';
import { reads, useRead, useReads, type SectionProps, type Space } from '../data';
import type { File } from '../api.generated';
import { navigate, useRoute } from '../route';
import { Empty, Loading, Pending, ReadError } from '../ui';
import { Pages } from './pages';
import { FolderTools } from './actions';
import { DropZone, Uploads } from './uploads';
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
  const mode = useNameMode();
  const better = betterName(file),
    original = originalName(file);
  // The name the person chose to see leads; the other is beside it when it differs.
  const name = mode === 'original' ? original : better;
  return (
    <span className="grow">
      <strong>{name}</strong>
      {better !== original && (
        <small>
          {mode === 'original'
            ? (betterNameSource(file) === 'ai' ? 'Suggested · ' : 'Pinned · ') + better
            : (betterNameSource(file) === 'ai' ? 'Suggested · ' : file.pinned_name ? 'Pinned · ' : '') + original}
        </small>
      )}
      {file.name !== original && file.name !== better && file.name !== name && <small>{file.name}</small>}
    </span>
  );
}
/**
 * One document: the name first, the date to the right. Search results across spaces say which space each is in.
 * Inside a folder (`table`) the row is a row of the list's table, so the column headings apply to it.
 */
export function Row({ space, file, showSpace, table }: { space: Space; file: File; showSpace?: boolean; table?: boolean }) {
  return (
    <div className="item" role={table ? 'row' : undefined}>
      <div className="item-name" role={table ? 'cell' : undefined}>
        <Link href={url(space, 'file', file.id)}>
          <DocumentIcon name={file.name} />
          <Names file={file} />
        </Link>
      </div>
      <div className="item-when" role={table ? 'cell' : undefined}>
        {showSpace && <small>{space.site.name}</small>}
        {displayDate(file.updated_at)}
      </div>
    </div>
  );
}
function FolderRow({ space, folder }: { space: Space; folder: { id: string; name: string } }) {
  return (
    <div className="item" role="row">
      <div className="item-name" role="cell">
        <Link href={url(space, 'folder', folder.id)}>
          <Folder size={19} aria-hidden />
          <span className="grow">
            <strong>{folder.name}</strong>
          </span>
        </Link>
      </div>
      <div className="item-when" role="cell" />
    </div>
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
type Sort = { key: 'name' | 'updated_at'; order: 'asc' | 'desc' };
function Heading({ label, column, sort, set }: { label: string; column: Sort['key']; sort: Sort; set: (s: Sort) => void }) {
  const active = sort.key === column;
  const Arrow = sort.order === 'asc' ? ArrowUp : ArrowDown;
  return (
    <div role="columnheader" aria-sort={active ? (sort.order === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        onClick={() => set({ key: column, order: active ? (sort.order === 'asc' ? 'desc' : 'asc') : column === 'name' ? 'asc' : 'desc' })}
      >
        {label}
        {active && <Arrow size={14} aria-hidden />}
      </button>
    </div>
  );
}
function Browse({ space, id }: { space: Space; id: string }) {
  const source = useRead(space, reads.getSource());
  const snapshot = useRead(space, reads.getFolder({ folderId: id }));
  const { data, error, loading } = snapshot;
  const [sort, set] = useState<Sort>({ key: 'name', order: 'asc' });
  // The server orders and pages by the name the person sees, so the order is right across pages.
  const names = useNameMode();
  const [folders, countFolders] = useState<number>();
  const [files, countFiles] = useState<number>();
  const onFolders = useCallback((n: number | undefined) => countFolders(n), []);
  const onFiles = useCallback((n: number | undefined) => countFiles(n), []);
  if (!data)
    // Without the folder there is still a heading and the way back to the start page.
    return (
      <>
        <header className="docs-head">
          <div className="crumbs">
            <nav aria-label="Breadcrumb">
              <Link href={base}>Documents</Link>
            </nav>
            <h1>{space.site.name}</h1>
          </div>
        </header>
        {loading ? <Loading as="rows">Loading folder…</Loading> : <ReadError space={space} name="Folder" error={error} />}
      </>
    );
  const name = id === root ? space.site.name : data.name;
  const ready = !error && !source.error && !!source.data;
  const connection = source.data?.source ?? null;
  const connected = ready && connection !== null;
  const mayUpload = ready && data.canWrite && (!connection || connection.canUpload);
  const refusal = !data.canWrite
    ? 'You can only read this folder.'
    : connection && !connection.canUpload
      ? 'This connected space does not take uploads.'
      : error || source.error
        ? 'Uploads are unavailable while this folder cannot be read.'
        : !source.data
          ? 'Uploads are unavailable until the space has answered.'
          : undefined;
  const empty = folders === 0 && files === 0;
  return (
    <DropZone target={{ space, id, path: data.path, connection }} name={name} refusal={mayUpload ? undefined : refusal}>
      <header className="docs-head">
        <div className="crumbs">
          <nav aria-label="Breadcrumb">
            <Link href={base}>Documents</Link>
            {id !== root && data.parent_id && data.parent_id !== id && <Crumbs space={space} id={data.parent_id} />}
          </nav>
          <h1>{name}</h1>
        </div>
        <FolderTools
          space={space}
          folder={data}
          name={name}
          root={id === root}
          // Who has access? does not wait for the source; what depends on it does.
          mayFolder={ready && !connected && data.canWrite}
          mayEdit={ready && !connected && data.canWrite}
          mayTrash={ready && !connected}
          upload={mayUpload ? { connection } : undefined}
        />
      </header>
      <ReadError space={space} name="Folder" error={error} />
      <SourceNote compact space={space} info={source.data} writable={data.canWrite} />
      <ReadError name="Source" space={space} error={source.error} />
      <div className="panel list" role="table" aria-label={'Documents in ' + name}>
        <div role="rowgroup">
          <div role="row" className="item list-head">
            <Heading label="Name" column="name" sort={sort} set={set} />
            <Heading label="Modified" column="updated_at" sort={sort} set={set} />
          </div>
        </div>
        <div role="rowgroup" key={sort.key + sort.order}>
          <Pages
            table
            empty={null}
            onCount={onFolders}
            label="folders"
            space={space}
            query={reads.listFolders({
              folderId: id,
              limit: 50,
              sort: 'name',
              order: sort.key === 'name' ? sort.order : 'asc',
            })}
          >
            {(f) => <FolderRow key={f.id} space={space} folder={f} />}
          </Pages>
          <Pages
            table
            empty={null}
            onCount={onFiles}
            label="files"
            space={space}
            query={reads.listFolder({ folderId: id, limit: 50, sort: sort.key, order: sort.order, names })}
          >
            {(f) => <Row key={f.id} space={space} file={f} table />}
          </Pages>
        </div>
      </div>
      {empty && (
        <Empty>
          {mayUpload
            ? 'This folder is empty. Drop files here or add them with New.'
            : 'This folder is empty.'}
        </Empty>
      )}
    </DropZone>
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
              <Row key={url(space, 'file', file.id)} space={space} file={file} showSpace />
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
/** Better or original names: the choice the person made in v1, which this browser keeps. */
function useShownNames(): NameMode {
  const [names, set] = useState<NameMode>(() => readViewPreferences().names ?? 'better');
  useEffect(() => watchViewPreferences((value) => set(value.names ?? 'better')), []);
  return names;
}
export default function Documents(props: SectionProps) {
  const names = useShownNames();
  return (
    <NameModeContext.Provider value={names}>
      <FileDrafts>
        <DocumentRoute {...props} />
      </FileDrafts>
    </NameModeContext.Provider>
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
            {(!space || file) && (
              <nav>
                <Link href={base}>Documents</Link>
              </nav>
            )}
            {!space && <h1 className="sr-only">Documents</h1>}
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
