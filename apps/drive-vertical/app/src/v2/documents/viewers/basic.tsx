import { useEffect, useRef, useState } from 'react';
import type { FileViewerElement } from '@canopy/plugin-sdk/web-component';
import { registerImageViewer, viewerRegistry } from '../../../image-viewer';
import { CsvTable } from '../../../csv-table';
import { findQuote } from '../quote';
import { showMark } from './mark';
import { WithText } from './use-text';
import type { ViewerProps } from './types';

registerImageViewer();

/** The text with the first place `quote` occurs marked. Else as it is. */
function Marked({ text, quote }: { text: string; quote?: string }) {
  const ref = useRef<HTMLElement>(null);
  const found = findQuote(text, quote);
  useEffect(() => showMark(ref.current), [found?.[0]]);
  if (!found) return <>{text}</>;
  return (
    <>
      {text.slice(0, found[0])}
      <mark ref={ref}>{text.slice(found[0], found[1])}</mark>
      {text.slice(found[1])}
    </>
  );
}
export function PlainText({ text, mark }: { text: string; mark?: string }) {
  return (
    <pre>
      <Marked text={text} quote={mark} />
    </pre>
  );
}
export function TextViewer(props: ViewerProps) {
  return <WithText {...props}>{(text) => <PlainText text={text} mark={props.mark} />}</WithText>;
}
export function CsvViewer(props: ViewerProps) {
  return <WithText {...props}>{(text) => <CsvTable text={text} />}</WithText>;
}
export function AudioViewer({ url }: ViewerProps) {
  return <audio controls preload="metadata" src={url} />;
}
export function VideoViewer({ url }: ViewerProps) {
  // A phone plays it in its place, and shows no picture of it before that unless it is asked for a moment in it.
  return <video controls playsInline preload="metadata" src={url + '#t=0.001'} />;
}
export function ImageViewer({ file, url }: ViewerProps) {
  const host = useRef<HTMLDivElement>(null);
  const [broken, setBroken] = useState(false);
  const { id, name, mime } = file;
  const viewer = viewerRegistry.resolve({ name, mime });
  useEffect(() => {
    if (!viewer || !host.current) return;
    const element = document.createElement(viewer.tagName) as FileViewerElement;
    element.addEventListener('viewer-error', () => setBroken(true));
    element.file = { id, name, mime, contentUrl: url };
    host.current.replaceChildren(element);
    return () => {
      element.file = null;
      element.remove();
    };
  }, [viewer?.tagName, name, mime, url, id]);
  // A photo from an iPhone (HEIC) is one that only some browsers can draw.
  if (broken)
    return (
      <p role="alert">
        This browser could not show the picture. <a href={url} download={name}>Download it</a>.
      </p>
    );
  return viewer ? <div className="viewer" ref={host} /> : <img src={url} alt={name} onError={() => setBroken(true)} />;
}
