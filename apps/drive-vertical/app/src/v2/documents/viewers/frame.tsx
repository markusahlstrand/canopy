import { useEffect, useRef, useState, type ReactNode } from 'react';
import { viewerCode } from '../../../api';
import { mediaSource, pluginDocument } from '../../../sandbox-document';
import { Loading } from '../../ui';
import { useActive } from '../../data';
import { useLeaveWarning } from '../../unsaved';
import { ConflictNotice } from '../edit/conflict';
import { useSaveText } from '../edit/save';
import '../edit/edit.css';
import { streams, type OwnViewer } from './own';
import type { ViewerProps } from './types';
import './frame.css';

/** Held whole here and once more in the frame. */
const LARGEST = 20_000_000;
const SLOW = 15_000;

type Props = ViewerProps & {
  viewer: OwnViewer;
  /** A new address for the same file, where `url` is a link that runs out. Without it `url` stays good. */
  renew?: () => Promise<string>;
  size: number | null;
  /** Shown under the reason when it does not work. */
  instead: ReactNode;
};

/** A viewer someone added, with the way out when it fails: the built-in one, or a new try. */
export default function OwnFrame(props: Props) {
  const { viewer, instead, size } = props;
  const active = useActive();
  const [opened, open] = useState(active);
  if (active && !opened) open(true);
  const tooLarge = size !== null && size > LARGEST && !streams(viewer, props.file);
  const [error, fail] = useState(tooLarge ? 'files over 20 MB are more than a viewer of your own is given' : '');
  const [turn, again] = useState(0);
  /** Only of a link that runs out: what Canopy holds is always read at the version asked for now. */
  const [renewed, setRenewed] = useState<string>();
  if (!opened) return null;
  if (!error) return <Frame key={turn} {...props} url={renewed ?? props.url} fail={fail} />;
  return (
    <>
      <p className="viewer-failed" role="alert">
        <span>
          {viewer.title} could not show this file: {error}.
        </span>{' '}
        {!tooLarge && (
          <wa-button
            size="small"
            appearance="outlined"
            onClick={async () => {
              // The link it was given may be spent by now, or lead to where the file was.
              const next = await props.renew?.().catch(() => undefined);
              if (next) setRenewed(next);
              fail('');
              again(turn + 1);
            }}
          >
            Try again
          </wa-button>
        )}
      </p>
      {instead}
    </>
  );
}

/**
 * The frame has an origin of its own that nothing shares: no cookies, no storage, no way to Canopy's page. It is
 * handed the bytes of this one file, or an address to play it from, and the quote to mark. It may fetch from the
 * addresses it asked for and was given, and nowhere else; that it leads itself away is stopped by the page's own policy (index.html) and ends it.
 */
function Frame({ viewer, file, space, url, renew, mark, saving, fail }: Props & { fail: (why: string) => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const loads = useRef(0);
  const plays = streams(viewer, file);
  /** The link the storage answers to. What Canopy itself holds is handed over as a file, since the frame cannot sign in. */
  const link = plays && renew ? url : undefined;
  const [page] = useState(() => pluginDocument(viewer.hosts, plays ? mediaSource(link) : undefined));
  const [drawn, setDrawn] = useState(false);
  const ended = useRef(false);
  const [changed, setChanged] = useState(false);
  const [sending, send] = useState(false);
  const saver = useSaveText(space, file.id);
  const may = saving === 'asking' ? undefined : saving;
  const latest = useRef({ saving: may, saver });
  latest.current = { saving: may, saver };
  /** What the next save is made on top of. */
  const base = useRef(file.versionId);
  useLeaveWarning(changed);
  const changing = (now: boolean) => {
    setChanged(now);
    latest.current.saving?.changing(now);
  };
  const answer = (error?: string) => frame.current?.contentWindow?.postMessage({ type: 'canopy:save-result', ok: !error, error }, '*');
  const write = async (text: string, over = base.current) => {
    send(true);
    const id = await latest.current.saver.save(text, over);
    send(false);
    if (id) {
      base.current = id;
      latest.current.saving?.saved(id);
      changing(false);
    }
    answer(id ? undefined : 'It was not saved.');
  };
  const end = (why: string) => {
    if (ended.current) return;
    ended.current = true;
    fail(why.replace(/[.\s]+$/, '').slice(0, 300));
  };
  const renewing = useRef(false);
  const another = async () => {
    if (!link || !renew || renewing.current) return;
    renewing.current = true;
    const next = await renew().catch(() => undefined);
    renewing.current = false;
    // The frame may play from one place. A file that has moved since is opened anew.
    if (next && mediaSource(next) !== mediaSource(link)) return end('the file has moved');
    frame.current?.contentWindow?.postMessage({ type: 'canopy:address', url: next }, '*');
  };
  useEffect(() => {
    ended.current = false;
    const gone = new AbortController();
    let ready = false;
    let timer = setTimeout(() => end('it did not start'), SLOW);
    const hear = async (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== 'null' || !event.data?.canopyPlugin || ended.current) return;
      if (event.data.type === 'error') return end(String(event.data.data));
      if (event.data.type === 'rendered') {
        clearTimeout(timer);
        return setDrawn(true);
      }
      if (event.data.type === 'dirty' && latest.current.saving) return changing(true);
      if (event.data.type === 'renew') return void another();
      if (event.data.type === 'action') {
        const { action, data } = event.data.data ?? {};
        if (action === 'clean') return changing(false);
        if (action !== 'save') return;
        if (!latest.current.saving) return answer('This file is read-only here.');
        if (typeof data?.content !== 'string') return answer('Only text can be saved.');
        changing(true);
        return void write(data.content);
      }
      if (event.data.type !== 'ready' || ready) return;
      ready = true;
      clearTimeout(timer);
      try {
        const [source, given] = await Promise.all([
          viewerCode(viewer.id, viewer.row.source_sha256!, viewer.space.site.slug),
          link
            ? { url: link }
            : fetch(url, { signal: gone.signal }).then(async (r) => {
                if (!r.ok) throw Error('the file could not be read');
                return plays ? { blob: await r.blob() } : { bytes: await r.arrayBuffer() };
              }),
        ]);
        if (gone.signal.aborted || ended.current) return;
        const bytes = 'bytes' in given ? given.bytes : undefined;
        if (bytes && bytes.byteLength > LARGEST) return end('files over 20 MB are more than a viewer of your own is given');
        timer = setTimeout(() => end('it did not finish'), SLOW);
        frame.current?.contentWindow?.postMessage(
          { type: 'render', source, mark, dark: document.documentElement.classList.contains('wa-dark'), file: { name: file.name, mime: file.mime, ...given, writable: !!latest.current.saving } },
          '*',
          bytes ? [bytes] : [],
        );
      } catch (e) {
        if (!gone.signal.aborted) end(e instanceof Error ? e.message : String(e));
      }
    };
    addEventListener('message', hear);
    return () => {
      gone.abort();
      latest.current.saving?.changing(false);
      clearTimeout(timer);
      removeEventListener('message', hear);
    };
  }, []);
  const { conflict } = saver;
  return (
    <>
    {saver.error && (
      <p className="edit-trouble" role="alert">
        Not saved. {saver.error}
      </p>
    )}
    {conflict && (
      <ConflictNotice
        conflict={conflict}
        busy={sending}
        onMine={() => void write(conflict.mine, conflict.theirs.id)}
        onTheirs={() => {
          saver.settle();
          changing(false);
        }}
      />
    )}
    <div className="viewer own" aria-busy={!drawn || sending} data-changed={changed || undefined}>
      <iframe
        ref={frame}
        title={`${file.name} in ${viewer.title}`}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={page}
        onLoad={() => {
          // Once for its own page. A second time it went somewhere else.
          if (++loads.current > 1) end('it tried to open another page and was stopped');
        }}
      />
      {!drawn && (
        <div className="own-wait">
          <Loading as="fill">{`Loading ${viewer.title}…`}</Loading>
        </div>
      )}
    </div>
    </>
  );
}
