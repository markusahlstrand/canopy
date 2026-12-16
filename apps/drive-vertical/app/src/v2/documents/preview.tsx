import { useEffect, useRef, useState } from 'react';
import { checkedApiFetch, TEXT_PREVIEW_LIMIT, versionContentUrl } from '../../api';
import { registerImageViewer, viewerRegistry } from '../../image-viewer';
import type { FileViewerElement } from '@canopy/plugin-sdk/web-component';
import { CsvTable } from '../../csv-table';
import { editableTextMime, isLockedName } from '../../../../src/editable-text';
import type { File, FileVersion } from '../api.generated';
import { Loading } from '../ui';
import { useActive, type Space } from '../data';
registerImageViewer();
type Props = { file: File; version: FileVersion; space: Space };
function TextBody({ file, version, space }: Props) {
  const active = useActive();
  const [body, set] = useState<{ text: string; truncated: boolean }>();
  const [error, fail] = useState('');
  const [retry, again] = useState(0);
  useEffect(() => {
    if (!active) return;
    let live = true;
    set(undefined);
    fail('');
    const controller = new AbortController();
    async function text() {
      const response = await checkedApiFetch(
        versionContentUrl(file.id, version.id, space.site.slug),
        { signal: controller.signal },
        space.site.slug,
      );
      if (!response.ok || !response.body) throw Error('Cannot read this version (HTTP ' + response.status + ').');
      const stream = response.body.pipeThrough(new TextDecoderStream('utf-8', { fatal: true })).getReader();
      let text = '';
      try {
        while (text.length <= TEXT_PREVIEW_LIMIT) {
          const chunk = await stream.read();
          if (chunk.done) break;
          text += chunk.value;
        }
        return { text: text.slice(0, TEXT_PREVIEW_LIMIT), truncated: text.length > TEXT_PREVIEW_LIMIT };
      } finally {
        void stream.cancel().catch(() => {});
      }
    }
    void text().then(
      (value) => {
        if (live) set(value);
      },
      (e) => {
        if (live) fail(e.message);
      },
    );
    return () => {
      live = false;
      controller.abort();
    };
  }, [active, file.id, version.id, space, retry]);
  if (error)
    return (
      <p role="alert">
        {error} <wa-button onClick={() => again(retry + 1)}>Retry</wa-button>
      </p>
    );
  if (!body) return <Loading />;
  return (
    <>
      {body.truncated && <p>Preview truncated. Download for the full text.</p>}
      {/\.csv$/i.test(file.name) || version.mime.startsWith('text/csv') ? (
        <CsvTable text={body.text} />
      ) : (
        <pre>{body.text}</pre>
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
          Download to view this PDF.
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
