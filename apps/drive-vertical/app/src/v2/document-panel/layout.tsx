import { lazy, Suspense, useEffect, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { PREVIEW_WIDTH_VAR, clampPreviewWidth, usePreviewWidth } from '../../preview-resize';
import { Loading } from '../loading';
import { PageGuard } from '../page-guard';
import { fetched } from '../../updated';
import { useDocPanel } from './context';
import './panel.css';

// The panel's code (the viewers, the preview) is fetched when the first document is opened.
const Panel = lazy(fetched(() => import('./panel')));

/** Below this width there is no room beside the list, and the panel covers the screen instead. */
const NARROW = '(max-width: 1099px)';
const watch = (notify: () => void) => {
  const query = matchMedia(NARROW);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};
const narrow = () => matchMedia(NARROW).matches;

/**
 * The page with the document panel beside it. Wide: the page keeps its place and its width gives way,
 * or, expanded, the panel lies over it and the page stays as it was underneath.
 * Narrow: the panel covers the screen, and what is behind it can neither be reached nor scrolled.
 */
export function PanelLayout({ children }: { children: ReactNode }) {
  const panel = useDocPanel();
  const open = !!panel?.target;
  const [width] = usePreviewWidth();
  const small = useSyncExternalStore(watch, narrow);
  const covering = small && open;
  useEffect(() => {
    document.documentElement.classList.toggle('doc-cover', covering);
    const behind = [
      document.getElementById('page'),
      // But for the Undo of a delete, which is shown above the panel and is soon over.
      ...Array.from(document.querySelectorAll('canopy-app-shell > :not(.split, .undo-notes)')),
    ];
    for (const element of behind) if (element) (element as HTMLElement).inert = covering;
    // The shell's own menu button is in its shadow DOM, which the loop above cannot reach.
    const shell = document.querySelector<HTMLElement & { covered: boolean }>('canopy-app-shell');
    if (shell) shell.covered = covering;
    return () => {
      if (shell) shell.covered = false;
      document.documentElement.classList.remove('doc-cover');
      for (const element of behind) if (element) (element as HTMLElement).inert = false;
    };
  }, [covering]);
  /** The panel's place while, or instead of, its code. */
  const shell = (children: ReactNode, busy?: boolean) => (
    <aside
      className="documents doc-panel"
      aria-label="Document"
      aria-busy={busy}
      style={{ [PREVIEW_WIDTH_VAR]: clampPreviewWidth(width) + 'px' } as CSSProperties}
    >
      <div className="doc-body">{children}</div>
    </aside>
  );
  const opening = shell(<Loading as="detail">Loading document…</Loading>, true);
  return (
    <div className="split" data-full={(open && !small && panel?.mode === 'full') || undefined}>
      {children}
      {open && (
        <PageGuard
          what="document"
          resetKey={panel.target!.space + ' ' + panel.target!.fileId}
          waiting={opening}
          // Narrow, the panel covers the screen, so there must be a way out of it.
          frame={(message) =>
            shell(
              <>
                <div>
                  <wa-button size="small" appearance="outlined" onClick={() => panel.close()}>
                    Close
                  </wa-button>
                </div>
                {message}
              </>,
            )
          }
        >
          <Suspense fallback={opening}>
            <Panel />
          </Suspense>
        </PageGuard>
      )}
    </div>
  );
}
