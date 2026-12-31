import { lazy, Suspense, type ComponentType, type ReactNode } from 'react';
import { viewerMatches } from '@canopy/core';
import { isSealed } from '@canopy/scope-drive/spec/model';
import { editableTextMime } from '../../../../../src/editable-text';
import { fetched } from '../../../updated';
import { PageGuard } from '../../page-guard';
import { Loading } from '../../ui';
import { AudioViewer, CsvViewer, ImageViewer, TextViewer } from './basic';
import type { ViewerProps } from './types';
import { VideoViewer } from './video';

export type { ViewerProps };

/**
 * A way to show a kind of file. Those here come with Canopy and run in its page. A viewer of one's own (own.ts) is
 * given the same, and is drawn by a frame that keeps its code away from the page (frame.tsx).
 */
export type Viewer = {
  id: string;
  /** What it is called where one is chosen. */
  title: string;
  /** MIME types (`image/*`) and extensions (`.md`), as in a plugin's manifest. */
  match: readonly string[];
  /** For a kind that a list of types cannot tell. */
  accepts?: (file: { name: string; mime: string }) => boolean;
  view: ComponentType<ViewerProps>;
};

/** In the order they are asked: the first that takes the file shows it. The large ones are fetched when needed. */
export const BUILT_IN: readonly Viewer[] = [
  { id: 'pdf', title: 'PDF', match: ['application/pdf', '.pdf'], view: lazy(fetched(() => import('./pdf'))) },
  { id: 'markdown', title: 'Markdown', match: ['text/markdown', '.md', '.markdown', '.mdx'], view: lazy(fetched(() => import('./markdown'))) },
  { id: 'csv', title: 'Table', match: ['text/csv', '.csv'], view: CsvViewer },
  { id: 'audio', title: 'Sound', match: ['audio/*'], view: AudioViewer },
  {
    id: 'video',
    title: 'Video',
    // By its name before a wrong label. Only `audio/*` is believed first: a recording of sound alone may be a `.webm` or `.mp4`.
    match: ['.mp4', '.m4v', '.webm', '.mov'],
    // TypeScript's `.ts` is labelled as a video by many systems.
    accepts: (file) => file.mime.startsWith('video/') && !editableTextMime(file.mime, file.name),
    view: VideoViewer,
  },
  { id: 'image', title: 'Picture', match: ['image/*'], view: ImageViewer },
  { id: 'text', title: 'Text', match: [], accepts: (file) => editableTextMime(file.mime, file.name), view: TextViewer },
];

/** None for an encrypted file: nothing here can read what is in it. */
export function viewerFor(file: { name: string; mime: string }): Viewer | undefined {
  if (isSealed(file.name, file.mime)) return undefined;
  const mime = file.mime.split(';')[0]!.trim().toLowerCase();
  const ext = file.name.includes('.') ? file.name.split('.').pop() : undefined;
  return BUILT_IN.find((viewer) => viewerMatches([...viewer.match], { mime, ext }) || viewer.accepts?.({ name: file.name, mime }));
}

/** Keeps a viewer to its own box: one that cannot be fetched or that breaks leaves the rest of the document alone. */
export function Guarded({ url, children }: { url: string; children: ReactNode }) {
  const waiting = <Loading as="fill">Loading preview…</Loading>;
  return (
    <PageGuard what="document" auto={false} resetKey={url} waiting={waiting}>
      <Suspense fallback={waiting}>{children}</Suspense>
    </PageGuard>
  );
}
export function View({ viewer, ...props }: ViewerProps & { viewer: Viewer }) {
  const Shown = viewer.view;
  return (
    <Guarded url={props.url}>
      <Shown {...props} />
    </Guarded>
  );
}
