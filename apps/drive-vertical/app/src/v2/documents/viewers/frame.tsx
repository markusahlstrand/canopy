import { useEffect, useRef, useState, type ReactNode } from 'react';
import { checkedApiFetch, viewerCode } from '../../../api';
import { pluginDocument } from '../../../sandbox-document';
import { Loading } from '../../ui';
import { useActive } from '../../data';
import type { OwnViewer } from './own';
import type { ViewerProps } from './types';
import './frame.css';

/** Held whole here and once more in the frame. */
const LARGEST = 20_000_000;
const SLOW = 15_000;

type Props = ViewerProps & { viewer: OwnViewer; size: number | null; /** Shown under the reason when it does not work. */ instead: ReactNode };

/** A viewer someone added, with the way out when it fails: the built-in one, or a new try. */
export default function OwnFrame(props: Props) {
  const { viewer, instead, size } = props;
  const active = useActive();
  const [opened, open] = useState(active);
  if (active && !opened) open(true);
  const [error, fail] = useState(size !== null && size > LARGEST ? 'files over 20 MB are more than a viewer of your own is given' : '');
  const [turn, again] = useState(0);
  if (!opened) return null;
  if (!error) return <Frame key={turn} {...props} fail={fail} />;
  return (
    <>
      <p className="viewer-failed" role="alert">
        <span>
          {viewer.title} could not show this file: {error}.
        </span>{' '}
        {(size === null || size <= LARGEST) && (
          <wa-button
            size="small"
            appearance="outlined"
            onClick={() => {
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
 * handed the bytes of this one file and the quote to mark. It may fetch from the addresses it asked for and was
 * given, and nowhere else; that it leads itself away is stopped by the page's own policy (index.html) and ends it.
 */
function Frame({ viewer, file, space, url, mark, fail }: Props & { fail: (why: string) => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const loads = useRef(0);
  const [drawn, setDrawn] = useState(false);
  const ended = useRef(false);
  const end = (why: string) => {
    if (ended.current) return;
    ended.current = true;
    fail(why.replace(/[.\s]+$/, '').slice(0, 300));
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
      if (event.data.type !== 'ready' || ready) return;
      ready = true;
      clearTimeout(timer);
      try {
        const [source, bytes] = await Promise.all([
          viewerCode(viewer.id, viewer.row.source_sha256!, viewer.space.site.slug),
          checkedApiFetch(url, { signal: gone.signal }, space.site.slug).then((r) => {
            if (!r.ok) throw Error('the file could not be read');
            return r.arrayBuffer();
          }),
        ]);
        if (gone.signal.aborted || ended.current) return;
        if (bytes.byteLength > LARGEST) return end('files over 20 MB are more than a viewer of your own is given');
        timer = setTimeout(() => end('it did not finish'), SLOW);
        frame.current?.contentWindow?.postMessage(
          { type: 'render', source, mark, dark: document.documentElement.classList.contains('wa-dark'), file: { name: file.name, mime: file.mime, bytes, writable: false } },
          '*',
          [bytes],
        );
      } catch (e) {
        if (!gone.signal.aborted) end(e instanceof Error ? e.message : String(e));
      }
    };
    addEventListener('message', hear);
    return () => {
      gone.abort();
      clearTimeout(timer);
      removeEventListener('message', hear);
    };
  }, []);
  return (
    <div className="viewer own" aria-busy={!drawn}>
      <iframe
        ref={frame}
        title={`${file.name} in ${viewer.title}`}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={pluginDocument(viewer.hosts)}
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
  );
}
