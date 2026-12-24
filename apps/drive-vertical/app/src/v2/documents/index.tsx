import { DocumentIcon, displayDate } from './display';
import { StartPage } from './start';
import { useNoteOpened } from './opened';
import { SourceNote } from './source';
import { useEffect, useState, type ReactNode } from 'react';
import { ROOT_FOLDER_ID as root } from '../../api';
import { betterName, originalName, betterNameSource, NameModeContext, useNameMode, type NameMode } from '../../names';
import { readViewPreferences, watchViewPreferences } from '../../view-preferences';
import { EditButton } from './edit/button';
import { DownloadLink, FileMenu, FileView } from './file';
import { reads, useRead, useReads, type SectionProps, type Space } from '../data';
import type { File } from '../api.generated';
import { navigate, useRoute } from '../route';
import { Empty, Loading, PageHeading, Pending, ReadError } from '../ui';
import { List } from './list';
import { DocLink, useDocPanel } from '../document-panel/context';
import { abilities } from './abilities';
import { sourceAbilities } from '../../source-abilities';
import { FolderTools } from './actions';
import { ChangeStatus, useChanges } from './changes';
import { UnsavedText } from './drafts';
import { DropZone, Uploads } from './uploads';
import './style.css';

import { Here } from './here';
import { base, url } from './links';
import { sourceLabel } from '../../source-notes';
import { Link } from './link';
import { Path, Trail } from './path';
import { InView, trailOf, useView, ViewMenu } from './views';
import { recall, remember } from './known';
import { docs, isPending } from './queue';
export { Link };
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
/** A folder's heading, or a document's. In the top bar it is outside the section, so it brings the section's name for its styles. */
function Head({ children }: { children: ReactNode }) {
  return (
    <PageHeading>
      <div className="documents">
        <header className="docs-head">{children}</header>
      </div>
    </PageHeading>
  );
}
function Browse({ space, id }: { space: Space; id: string }) {
  const source = useRead(space, reads.getSource());
  const snapshot = useRead(space, reads.getFolder({ folderId: id }));
  const changes = useChanges(space, !!source.data?.source);
  const inView = useView(space, id === root);
  const { data, error, loading } = snapshot;
  useEffect(() => {
    if (data) remember(space, [data]);
  }, [space, data]);
  // What a list has shown of this folder names it, and the way to it, before it has answered.
  const seen = data ?? recall(space, id);
  // One that may not be read says nothing about what is above it.
  const above = id === root || (error && !seen) ? null : seen?.parent_id && seen.parent_id !== id ? seen.parent_id : undefined;
  if (!data)
    // Without the folder there is still a heading and the way back to the start page.
    return (
      <div className="folder-coming">
        <Head>
          <Path space={space} upTo={above} />
          <h1>{id === root || error ? space.site.name : (seen?.name ?? '\u00a0')}</h1>
        </Head>
        {loading ? (
          <>
            {/* The room its Sort menu will take. */}
            <div className="list-tools" />
            <Loading as="folder" rows={6}>Loading folder…</Loading>
          </>
        ) : (
          <ReadError space={space} name="Folder" error={error} />
        )}
      </div>
    );
  const name = id === root ? space.site.name : data.name;
  const down = trailOf(space, inView);
  const tools = id === root && <ViewMenu space={space} {...inView} />;
  const ready = !error && snapshot.cached === undefined && !source.error && !!source.data;
  const connection = source.data?.source ?? null;
  const can = abilities({ known: ready, canWrite: data.canWrite, connection });
  /** What may be done here is known, or cannot be found out. */
  const settled = ready || (!loading && !source.loading && !!(error || source.error));
  const mayUpload = ready && data.canWrite && (!connection || connection.canUpload);
  const refusal = snapshot.cached !== undefined
    ? 'Uploads are unavailable until the space has answered.'
    : !data.canWrite
    ? 'You can only read this folder.'
    : connection && !connection.canUpload
      ? 'This connected space does not take uploads.'
      : error || source.error
        ? 'Uploads are unavailable while this folder cannot be read.'
        : !source.data
          ? 'Uploads are unavailable until the space has answered.'
          : undefined;
  return (
    <DropZone
      target={{ space, id, path: data.path, connection }}
      name={name}
      refusal={mayUpload ? undefined : refusal}
      settled={settled}
      mayCreate={can.create}
    >
      <Head>
        {down ? <Trail levels={down.above} whole /> : <Path space={space} upTo={above} />}
        <h1>{down?.name ?? name}</h1>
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
          settled={settled}
        />
      </Head>
      <Here space={space} name={name} />
      <ReadError space={space} name="Folder" error={error} />
      <SourceNote space={space} info={source.data} writable={data.canWrite} />
      <ReadError name="Source" space={space} error={source.error} />
      {connection && <ChangeStatus space={space} changes={changes} can={can} />}
      {inView.waiting || inView.view ? (
        <InView space={space} {...inView} can={can} changes={changes} known={settled} tools={tools} />
      ) : (
        <List
          space={space}
          folderId={id}
          label={'Documents in ' + name}
          can={can}
          changes={changes}
          known={settled}
          tools={tools}
          emptyText={mayUpload ? 'This folder is empty. Drop files here or add them with New.' : 'This folder is empty.'}
        />
      )}
    </DropZone>
  );
}
/**
 * A folder that was asked for and is not made yet. It can be opened and looked at; once Canopy has made it
 * the address changes to the folder itself. One that was refused leaves the way up.
 */
function Placeholder({ space, id }: { space: Space; id: string }) {
  const queue = docs(space);
  const made = queue.real(id);
  const there = queue.placeholder(id);
  useEffect(() => {
    if (made) navigate(url(space, 'folder', made), true);
  }, [made]);
  return (
    <>
      <Head>
        <Path space={space} upTo={there?.parentId ?? root} />
        <h1>{there?.name ?? '\u00a0'}</h1>
      </Head>
      {there?.failed || !there ? (
        <Empty>
          This folder was not made.{' '}
          <Link href={url(space, 'folder', there?.parentId ?? root)}>Back to where it was to be</Link>
        </Empty>
      ) : (
        <p className="muted">This folder is empty.</p>
      )}
    </>
  );
}
function Open({ space, id }: { space: Space; id: string }) {
  const { data, error, loading } = useRead(space, reads.getFile({ fileId: id }));
  useNoteOpened(space, data?.file.id);
  const mode = useNameMode();
  return (
    <>
      <Head>
        <Path space={space} upTo={data?.file.folder_id} />
        <h1>{data ? (mode === 'original' ? originalName(data.file) : betterName(data.file)) : loading ? '\u00a0' : 'Document'}</h1>
        {data && <EditButton space={space} {...data} canWrite={data.canWrite && !error} />}
        {data && <DownloadLink space={space} {...data} />}
        {data && <FileMenu space={space} {...data} canWrite={data.canWrite && !error} />}
      </Head>
      {loading && <Loading as="detail">Loading document…</Loading>}
      <ReadError space={space} error={error} name="File" />
      {!data && !loading && <UnsavedText space={space} id={id} />}
      {data && <FileView space={space} {...data} canWrite={data.canWrite && !error} />}
    </>
  );
}
/** Every document that matches, from "All documents with …" in the search. */
function Results({ visible, term }: { visible: Space[]; term: string }) {
  const results = useReads(term.length >= 2 ? visible : [], reads.search({ term }));
  const hits = results.flatMap(({ data, space, error }) =>
    error ? [] : (data?.hits.map((file) => ({ file, space })) ?? []),
  );
  return (
    <>
      <nav>
        <Link href={base}>Documents</Link>
      </nav>
      {term.length < 2 ? (
        <Empty>Enter at least two characters to search.</Empty>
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
function Start(props: SectionProps) {
  const term = useRoute().query.get('q')?.trim();
  return term ? <Results visible={props.visible} term={term} /> : <StartPage {...props} />;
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
            {!space && (
              <nav>
                <Link href={base}>Documents</Link>
              </nav>
            )}
            {!space && <h1 className="sr-only">Documents</h1>}
            {!space ? (
              <Empty>Space unavailable in this view</Empty>
            ) : file ? (
              <Open key={url(space, 'file', file)} space={space} id={file} />
            ) : isPending(folder) ? (
              <Placeholder key={url(space, 'folder', folder)} space={space} id={folder} />
            ) : (
              <Browse key={url(space, 'folder', folder)} space={space} id={folder} />
            )}
          </>
        )}
      </Uploads>
    </section>
  );
}
