import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, X } from 'lucide-react';
import { predicateById } from '@canopy/scope-drive/spec/model';
import { PreviewResizeHandle, PREVIEW_WIDTH_VAR, clampPreviewWidth, usePreviewWidth } from '../../preview-resize';
import { betterName, originalName } from '../../names';
import { reads, useRead, useReads, type Space } from '../data';
import type { File, FileVersion } from '../api.generated';
import { Loading } from '../loading';
import { navigate, useLocation } from '../route';
import { Preview } from '../documents/preview';
import { Access } from '../documents/access';
import { UnsavedText, useUnsavedText } from '../documents/drafts';
import {
  Comments,
  FileFacts,
  FileInfo,
  FileIntro,
  FileReadings,
  FileVersions,
  Related,
  SectionsOpen,
  type Props as FileProps,
} from '../documents/file';
import { displayDate } from '../documents/display';
import { url } from '../documents/links';
import '../documents/style.css';
import './panel.css';
import { sameTarget, type DocTarget } from './address';
import { useDocPanel, type DocSource } from './context';

/** Focus moves in when the panel opens, onto what a screen reader should read first. A stable function, so only on mount. */
const focusFirst = (element: HTMLElement | null) => element?.focus({ preventScroll: true });
type Loaded = { file: File; version: FileVersion | null };

/** What stands where a document would be: it is not there, or the person may not read it. Nothing about its content. */
function Unavailable({ space }: { space?: Space }) {
  return (
    <p className="doc-message" role="status">
      This document can’t be opened{space ? ' from ' + space.site.name : ''}. It may have been removed, or you may not have
      access to it.
    </p>
  );
}

/** The quote a fact rests on. After a reload only the fact's id is in the address, so it is looked up again. */
function WithQuote({
  space,
  target,
  given,
  children,
}: {
  space: Space;
  target: DocTarget;
  given?: string;
  children: (quote?: string) => ReactNode;
}) {
  if (given !== undefined || !target.claimId) return <>{children(given)}</>;
  return <Lookup space={space} target={target}>{children}</Lookup>;
}
function Lookup({ space, target, children }: { space: Space; target: DocTarget; children: (quote?: string) => ReactNode }) {
  const { data } = useRead(space, reads.fileGraph({ fileId: target.fileId }));
  const claim = data?.claims.find((c) => c.id === target.claimId);
  return <>{children(claim?.quote && !predicateById(claim.predicate)?.sensitive ? claim.quote : undefined)}</>;
}

/** Shows `wanted` when it is not the newest, with a way to the newest. */
function Versions({
  space,
  loaded,
  wanted,
  quote,
}: {
  space: Space;
  loaded: Loaded;
  wanted?: string;
  quote?: string;
}) {
  const current = loaded.version;
  const [newest, setNewest] = useState(false);
  if (!current) return <p className="doc-message">No stored content available.</p>;
  if (!wanted || wanted === current.id || newest)
    return (
      <>
        {newest && wanted && wanted !== current.id && (
          <p className="doc-note">
            Showing the newest version, from {displayDate(current.created_at)}.{' '}
            <wa-button size="small" appearance="plain" onClick={() => setNewest(false)}>
              Show the version this came from
            </wa-button>
          </p>
        )}
        <Preview key={current.id} space={space} file={loaded.file} version={current} mark={quote} />
      </>
    );
  return <Earlier space={space} loaded={loaded} wanted={wanted} quote={quote} newer={() => setNewest(true)} />;
}
function Earlier({
  space,
  loaded,
  wanted,
  quote,
  newer,
}: {
  space: Space;
  loaded: Loaded;
  wanted: string;
  quote?: string;
  newer: () => void;
}) {
  const current = loaded.version!;
  // Asked for by id, so a version far back in the history is found as well as a recent one.
  const asked = useRead(space, reads.getVersion({ fileId: loaded.file.id, versionId: wanted }));
  const found = asked.data?.version;
  if (!found && asked.loading) return <Loading as="detail">Loading version…</Loading>;
  // A read that failed says so, rather than passing for a version that is gone.
  if (!found && asked.error && !asked.denied)
    return (
      <p className="doc-message" role="status">
        Could not load the version this came from.{' '}
        <wa-button size="small" appearance="outlined" onClick={space.refresh}>
          Try again
        </wa-button>
      </p>
    );
  if (!found)
    return (
      <>
        <p className="doc-note">
          The version this came from isn’t available. Showing the newest, from {displayDate(current.created_at)}.
        </p>
        <Preview key={current.id} space={space} file={loaded.file} version={current} mark={quote} />
      </>
    );
  return (
    <>
      <p className="doc-note">
        A newer version of this document exists, from {displayDate(current.created_at)}. This is the version from{' '}
        {displayDate(found.created_at)}, the one this was read from.{' '}
        <wa-button size="small" appearance="outlined" onClick={newer}>
          Show the newer version
        </wa-button>
      </p>
      <Preview key={found.id} space={space} file={loaded.file} version={found} mark={quote} />
    </>
  );
}

const TABS = ['Preview', 'Details', 'Facts', 'Versions', 'Comments'] as const;
type Tab = (typeof TABS)[number];

/** What the file page has besides the preview, a tab each. */
function Section({ tab, ...props }: FileProps & { tab: Exclude<Tab, 'Preview'> }) {
  if (tab === 'Versions') return <FileVersions {...props} />;
  if (tab === 'Comments') return <Comments {...props} />;
  if (tab === 'Facts')
    return (
      <>
        <FileReadings {...props} />
        <FileFacts {...props} />
      </>
    );
  return (
    <>
      <FileIntro {...props} />
      <FileInfo {...props} />
      <Related {...props} />
      <Access inherited space={props.space} id={props.file.folder_id} />
    </>
  );
}

/**
 * The preview and the other sections. One is shown at a time, each scrolling on its own, and one that has
 * been opened stays, so that going back to it finds it as it was.
 */
function Tabbed({ tab, seen, preview, ...props }: FileProps & { tab: Tab; seen: Tab[]; preview: ReactNode }) {
  return (
    <SectionsOpen value>
      {TABS.filter((t) => t === 'Preview' || seen.includes(t)).map((t) => (
        <div key={t} className="doc-body" role="group" aria-label={t} hidden={t !== tab}>
          {t === 'Preview' ? preview : <Section tab={t} {...props} />}
        </div>
      ))}
    </SectionsOpen>
  );
}

/**
 * A delete in a connected space is done by its storage, some time after the person said yes. Once it is, the panel
 * has nothing to show and closes, unless it holds text about the file that was never saved.
 */
function useCloseOnceDeleted(space: Space, fileId: string, gone: boolean) {
  const { close } = useDocPanel()!;
  const connected = !!useRead(space, reads.getSource()).data?.source;
  const asked = useReads(connected ? [space] : [], reads.sourceChanges({}))[0]?.data?.changes;
  const unsaved = useUnsavedText(space, fileId).texts.length > 0;
  const deleting = useRef('');
  const change = asked?.find((c) => c.entityId === fileId && c.op === 'delete');
  useEffect(() => {
    if (change) deleting.current = change.state === 'sending' ? fileId : '';
  }, [fileId, change?.id, change?.state]);
  useEffect(() => {
    if (!gone || unsaved || deleting.current !== fileId) return;
    deleting.current = '';
    close();
  }, [gone, unsaved, fileId, change?.state]);
}

function Document({ space, target, source }: { space: Space; target: DocTarget; source?: DocSource }) {
  const read = useRead(space, reads.getFile({ fileId: target.fileId }));
  const panel = useDocPanel()!;
  const inDocuments = useLocation().section === 'documents';
  // Another document starts on its preview, and so does another fact of the same one: its quote is there.
  const key = target.space + ' ' + target.fileId;
  const from = (target.versionId ?? '') + ' ' + (target.claimId ?? '');
  const [view, setView] = useState<{ file: string; from: string; tab: Tab; seen: Tab[] }>({
    file: key,
    from,
    tab: 'Preview',
    seen: [],
  });
  const now =
    view.file !== key
      ? { file: key, from, tab: 'Preview' as Tab, seen: [] }
      : view.from !== from
        ? { ...view, from, tab: 'Preview' as Tab }
        : view;
  if (now !== view) setView(now);
  const { tab, seen } = now;
  const { error, loading } = read;
  const data = read.data?.file ? read.data : undefined;
  const file = data?.file;
  const unavailable = !data && (!!error || !!read.data);
  useCloseOnceDeleted(space, target.fileId, unavailable);
  const [name, original] = file ? [betterName(file), originalName(file)] : ['Document', ''];
  const [width, saveWidth] = usePreviewWidth();
  const here = panel.sources.findIndex((s) => sameTarget(s, target));
  const several = panel.sources.length > 1 && here >= 0;
  const stepped = panel.current?.listed ? 'file' : 'source';
  const full = panel.mode === 'full';
  const step = (by: number) => {
    const next = panel.sources[(here + by + panel.sources.length) % panel.sources.length]!;
    panel.open(next, panel.sources);
  };

  return (
    <aside
      className="documents doc-panel"
      aria-label="Document"
      style={{ [PREVIEW_WIDTH_VAR]: clampPreviewWidth(width) + 'px' } as CSSProperties}
    >
      <PreviewResizeHandle plain width={width} onChange={saveWidth} />
      <header className="doc-head">
        <div className="doc-top">
          <div className="doc-title">
            <h2 ref={focusFirst} tabIndex={-1}>
              {unavailable ? 'Document unavailable' : name}
            </h2>
            <small>
              {file && original !== name ? original + ' · ' : ''}
              {space.site.name}
            </small>
          </div>
          <div className="doc-window">
            <button
              type="button"
              className="doc-size"
              aria-label={full ? 'Dock to the side' : 'Open full screen'}
              title={full ? 'Dock to the side' : 'Open full screen'}
              onClick={() => panel.setMode(full ? 'split' : 'full')}
            >
              {full ? <Minimize2 size={17} aria-hidden /> : <Maximize2 size={17} aria-hidden />}
            </button>
            <wa-button size="small" appearance="outlined" onClick={panel.close}>
              <X size={16} slot="start" aria-hidden />
              Close
            </wa-button>
          </div>
        </div>
        {(several || (!unavailable && !inDocuments)) && (
          <div className="doc-actions">
            {several && (
              <div className="doc-steps" role="group" aria-label={stepped === 'file' ? 'Files' : 'Sources'}>
                <button type="button" aria-label={'Previous ' + stepped} onClick={() => step(-1)}>
                  <ChevronLeft size={18} aria-hidden />
                </button>
                <span aria-live="polite">
                  {here + 1} of {panel.sources.length}
                </span>
                <button type="button" aria-label={'Next ' + stepped} onClick={() => step(1)}>
                  <ChevronRight size={18} aria-hidden />
                </button>
              </div>
            )}
            {!unavailable && !inDocuments && (
              <a
                href={url(space, 'file', target.fileId)}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  e.preventDefault();
                  navigate(e.currentTarget.href);
                }}
              >
                Open in Documents
              </a>
            )}
          </div>
        )}
        {!unavailable && (
          <div className="tabs doc-tabs" role="group" aria-label="Document sections">
            {TABS.map((t) => (
              <button
                key={t}
                type="button"
                aria-pressed={t === tab}
                onClick={() => setView({ ...now, tab: t, seen: seen.includes(t) ? seen : [...seen, t] })}
              >
                {t}
              </button>
            ))}
          </div>
        )}
      </header>
      {!data ? (
        <div className="doc-body">
          {loading && <Loading as="detail">Loading document…</Loading>}
          {unavailable && <Unavailable space={space} />}
          {unavailable && <UnsavedText space={space} id={target.fileId} />}
        </div>
      ) : (
        <Tabbed
          key={key}
          space={space}
          {...data}
          canWrite={data.canWrite && !error}
          tab={tab}
          seen={seen}
          preview={
            <WithQuote key={target.fileId + (target.claimId ?? '')} space={space} target={target} given={source?.quote}>
              {(quote) => (
                <>
                  {quote && (
                    <figure className="doc-quote">
                      <figcaption>From the fact</figcaption>
                      <blockquote>{quote}</blockquote>
                    </figure>
                  )}
                  <Versions
                    key={target.fileId + (target.versionId ?? '')}
                    space={space}
                    loaded={data}
                    wanted={target.versionId}
                    quote={quote}
                  />
                </>
              )}
            </WithQuote>
          }
        />
      )}
    </aside>
  );
}

/** The document beside the page. Mounted only while one is open. */
export default function DocPanel() {
  const panel = useDocPanel();
  const target = panel?.target;
  if (!panel || !target) return null;
  const space = panel.spaces.find((s) => s.site.slug === target.space);
  if (!space)
    return (
      <aside className="documents doc-panel" aria-label="Document">
        <header className="doc-head">
          <div className="doc-top">
            <h2 ref={focusFirst} tabIndex={-1}>
              Document unavailable
            </h2>
            <wa-button size="small" appearance="outlined" onClick={panel.close}>
              Close
            </wa-button>
          </div>
        </header>
        <div className="doc-body">
          <Unavailable />
        </div>
      </aside>
    );
  return <Document space={space} target={target} source={panel.current} />;
}
