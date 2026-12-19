import { DocumentIcon, Spaces, displayDate } from './display';
import { SourceNote } from './source';
import { useEffect, useState, type ReactNode } from 'react';
import { ROOT_FOLDER_ID as root } from '../../api';
import { betterName, originalName, betterNameSource, NameModeContext, useNameMode, type NameMode } from '../../names';
import { readViewPreferences, watchViewPreferences } from '../../view-preferences';
import { FileView } from './file';
import { reads, useRead, useReads, type SectionProps, type Space } from '../data';
import type { File } from '../api.generated';
import { navigate, useRoute } from '../route';
import { Empty, Loading, Pending, ReadError } from '../ui';
import { List } from './list';
import { DocLink, useDocPanel } from '../document-panel/context';
import { abilities } from './abilities';
import { sourceAbilities } from '../../source-abilities';
import { FolderTools } from './actions';
import { ChangeStatus, useChanges } from './changes';
import { UnsavedText } from './drafts';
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
export function Names({ file, children }: { file: File; children?: ReactNode }) {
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
          {(betterNameSource(file) === 'ai' ? 'Suggested · ' : file.pinned_name ? 'Pinned · ' : '') +
            (mode === 'original' ? better : original)}
        </small>
      )}
      {file.name !== original && file.name !== better && file.name !== name && <small>{file.name}</small>}
      {children}
    </span>
  );
}
/** A search result: the name first, the date to the right, and which space it is in. */
export function Row({ space, file }: { space: Space; file: File }) {
  const target = useDocPanel()?.target;
  return (
    <div className="item">
      <div className="item-name">
        <DocLink
          space={space}
          source={{ fileId: file.id }}
          current={target?.space === space.site.slug && target.fileId === file.id}
        >
          <DocumentIcon name={file.name} />
          <Names file={file} />
        </DocLink>
      </div>
      <div className="item-when">
        <small>{space.site.name}</small>
        {displayDate(file.updated_at)}
      </div>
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
function Browse({ space, id }: { space: Space; id: string }) {
  const source = useRead(space, reads.getSource());
  const snapshot = useRead(space, reads.getFolder({ folderId: id }));
  const changes = useChanges(space, !!source.data?.source);
  const { data, error, loading } = snapshot;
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
  const can = abilities({ known: ready, canWrite: data.canWrite, connection });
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
          can={can}
          busy={changes.busy(id)}
          // The trash is open to whoever can write somewhere in the space, not only here.
          mayTrash={ready && (!connection || sourceAbilities(connection).delete)}
          upload={mayUpload ? { connection } : undefined}
        />
      </header>
      <ReadError space={space} name="Folder" error={error} />
      <SourceNote compact space={space} info={source.data} writable={data.canWrite} />
      <ReadError name="Source" space={space} error={source.error} />
      {connection && <ChangeStatus space={space} changes={changes} can={can} />}
      <List
        space={space}
        folderId={id}
        label={'Documents in ' + name}
        can={can}
        changes={changes}
        emptyText={mayUpload ? 'This folder is empty. Drop files here or add them with New.' : 'This folder is empty.'}
      />
    </DropZone>
  );
}
function Open({ space, id }: { space: Space; id: string }) {
  const { data, error, loading } = useRead(space, reads.getFile({ fileId: id }));
  return (
    <>
      {loading && <Loading as="detail">Loading document…</Loading>}
      <ReadError space={space} error={error} name="File" />
      {!data && !loading && <UnsavedText space={space} id={id} />}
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
      <DocumentRoute {...props} />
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
