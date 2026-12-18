import { useEffect, useRef, useState } from 'react';
import { fileBodyAsText, versionContentUrl } from '../../api';
import { registerImageViewer, viewerRegistry } from '../../image-viewer';
import type { FileViewerElement } from '@canopy/plugin-sdk/web-component';
import { CsvTable } from '../../csv-table';
import { editableTextMime, isLockedName } from '../../../../src/editable-text';
import type { File, FileVersion } from '../api.generated';
import { Loading } from '../ui';
import { useActive, type Space } from '../data';
registerImageViewer();
type Props = { file: File; version: FileVersion; space: Space; /** Text to find and mark in a text document: the quote a fact rests on. */ mark?: string };
const squash = (text: string) => text.replace(/\s+/g, ' ');
/** The text with the first place `quote` occurs marked, ignoring case and how the lines are broken. Else as it is. */
function Marked({ text, quote }: { text: string; quote?: string }) {
  const ref = useRef<HTMLElement>(null);
  const found = (() => {
    const want = quote ? squash(quote).trim().toLowerCase() : '';
    if (want.length < 3) return null;
    // Each character of the squashed text remembers where it came from, so the mark lands on the original.
    let flat = '';
    const at: number[] = [];
    for (let i = 0; i < text.length; i++) {
      const space = /\s/.test(text[i]!);
      if (space && flat.endsWith(' ')) continue;
      flat += space ? ' ' : text[i]!.toLowerCase();
      at.push(i);
    }
    const start = flat.indexOf(want);
    return start < 0 ? null : ([at[start]!, at[start + want.length - 1]! + 1] as const);
  })();
  // Scrolls only the box the text is in, never the page behind it.
  useEffect(() => {
    const mark = ref.current;
    const box = mark?.closest<HTMLElement>('.doc-body') ?? mark?.closest<HTMLElement>('pre');
    if (mark && box) box.scrollTop += mark.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 3;
  }, [found?.[0]]);
  if (!found) return <>{text}</>;
  return (
    <>
      {text.slice(0, found[0])}
      <mark ref={ref}>{text.slice(found[0], found[1])}</mark>
      {text.slice(found[1])}
    </>
  );
}
function TextBody({ file, version, space, mark }: Props) {
  const active = useActive();
  const [body, set] = useState<{ text: string; truncated: boolean }>();
  const [error, fail] = useState('');
  const [retry, again] = useState(0);
  useEffect(() => {
    // A version never changes, so one that is here is not read again when the section is shown again.
    if (!active || body) return;
    let live = true;
    fail('');
    void fileBodyAsText(file.id, version.id, space.site.slug).then(
      (value) => {
        if (live) set(value);
      },
      (e) => {
        if (live) fail(e.message);
      },
    );
    return () => {
      live = false;
    };
  }, [active, file.id, version.id, space, retry]);
  if (error)
    return (
      <p role="alert">
        {error} <wa-button onClick={() => again(retry + 1)}>Retry</wa-button>
      </p>
    );
  if (!body) return <Loading>Loading preview…</Loading>;
  return (
    <>
      {body.truncated && <p>Preview truncated. Download for the full text.</p>}
      {/\.csv$/i.test(file.name) || version.mime.startsWith('text/csv') ? (
        <CsvTable text={body.text} />
      ) : (
        <pre>
          <Marked text={body.text} quote={mark} />
        </pre>
      )}
    </>
  );
}
function ImageBody({ file, version, space }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const contentUrl = versionContentUrl(file.id, version.id, space.site.slug);
  const name = file.name,
    mime = version.mime;
  const viewer = viewerRegistry.resolve({ name, mime });
  useEffect(() => {
    if (!viewer || !host.current) return;
    const element = document.createElement(viewer.tagName) as FileViewerElement;
    element.file = { id: file.id, name, mime, contentUrl };
    host.current.replaceChildren(element);
    return () => {
      element.file = null;
      element.remove();
    };
  }, [viewer, name, mime, contentUrl, file.id]);
  return viewer ? <div className="viewer" ref={host} /> : <img src={contentUrl} alt={name} />;
}
export function Preview(props: Props) {
  const { file, version, space } = props;
  const src = versionContentUrl(file.id, version.id, space.site.slug);
  const mime = version.mime.split(';')[0]!.toLowerCase().trim();
  if (version.source !== 'blob') return <p>External version. Open the source in v1.</p>;
  return (
    <div className="panel preview">
      <div className="tools">
        <small>
          {mime} · {version.size.toLocaleString()} bytes
        </small>
        <a href={src} download={file.name}>
          Download
        </a>
      </div>
      {isLockedName(file.name) ? (
        <p>Open with Locked Notes in v1.</p>
      ) : mime.startsWith('image/') ? (
        <ImageBody {...props} />
      ) : mime === 'application/pdf' ? (
        <object className="viewer" data={src} type="application/pdf" aria-label={file.name}>
          This browser will not show the PDF here.{' '}
          <a href={src} target="_blank" rel="noreferrer">
            Open it in a new tab
          </a>{' '}
          or download it.
        </object>
      ) : mime.startsWith('audio/') ? (
        <audio controls preload="metadata" src={src} />
      ) : mime.startsWith('video/') ? (
        <video controls preload="metadata" src={src} />
      ) : editableTextMime(mime, file.name) || /\.csv$/i.test(file.name) ? (
        <TextBody {...props} />
      ) : (
        <p>No built-in preview. Try installed viewers in v1.</p>
      )}
    </div>
  );
}
